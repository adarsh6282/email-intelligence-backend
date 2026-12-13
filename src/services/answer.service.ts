import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { answerSettings } from "../config/answer";
import { AnswerRepository, type AnswerDocument } from "../repositories/answer.repository";
import { answerIdSchema, questionSchema, type AnswerResponse, type AnswerRevision } from "../types/answer.types";
import { canonical, sha256 } from "../utils/financial-v6-evidence";
import { analyzeFinancialQuery } from "../utils/financial-query-analysis";
import {
  answerSourceIds, buildAnswerAtoms, fitAnswerPrompt, needsCurrentThread, numberAnswerAtom,
  PROMPT_VERSION, VERIFICATION_VERSION, type RerankedAnswerEvidence,
} from "./answer-context.service";
import { parseGeneratedAnswer, verifyClaims } from "./claim-verification.service";
import { EvidenceRerankingService } from "./evidence-reranking.service";
import { OllamaAnswerService } from "./ollama-answer.service";

type Failure = NonNullable<AnswerResponse["failureCode"]>;
type Repository = Pick<AnswerRepository, "document" | "sources" | "cached" | "persist" | "history" | "detail">;
type Diagnostics = {
  response: AnswerResponse;
  rejected: ReturnType<typeof verifyClaims>["rejected"];
  modelCalls: number;
  cacheHit: boolean;
};

export class AnswerNotFound extends Error {}
export class AnswerInputError extends Error {}

const unavailable = "The answer request could not be completed.";
const insufficient = "I could not establish the requested information from the retrieved evidence.";
const unique = (values: string[]) => [...new Set(values)];

export function validateAnswerQuestion(raw: unknown) {
  try {
    const question = questionSchema.parse(raw);
    analyzeFinancialQuery(question);
    return question;
  } catch {
    throw new AnswerInputError("Supply a nonempty question of at most 512 characters within the supported query limits.");
  }
}

function failure(emailId: string, question: string, code: Failure, start: number): Diagnostics {
  return { response: {
    emailId, question, status: "FAILED", failureCode: code, answer: unavailable, claims: [], citations: [],
    missingEvidence: [], warnings: [], calculationAllowed: false,
    timings: { retrievalMs: 0, generationMs: 0, verificationMs: 0, totalMs: performance.now() - start },
  }, rejected: [], modelCalls: 0, cacheHit: false };
}

function revisionFor(scope: AnswerDocument, result: RerankedAnswerEvidence | null, evidenceHash: string,
  model: AnswerRevision["model"], runNonce: string | null): AnswerRevision {
  return {
    documentId: scope.documentId, attachmentId: scope.attachmentId, sourceSha256: scope.sourceSha256,
    chunkRevision: result?.original.chunkRevision ?? null, chunkOutputHash: result?.original.chunkOutputHash ?? null,
    financialRevision: result?.original.financialRevision ?? null, model,
    evidenceHash, promptVersion: PROMPT_VERSION, verificationVersion: VERIFICATION_VERSION, runNonce,
  };
}

export class AnswerService {
  private active = 0;

  constructor(
    private readonly repository: Repository = new AnswerRepository(),
    private readonly retrieval: Pick<EvidenceRerankingService, "search"> = new EvidenceRerankingService(),
    private readonly model: Pick<OllamaAnswerService, "identify" | "generate"> = new OllamaAnswerService(),
    private readonly settings = answerSettings,
  ) {}

  async ask(rawEmailId: string, rawQuestion: unknown, options: { signal?: AbortSignal; bypassCache?: boolean } = {}): Promise<Diagnostics> {
    const emailId = answerIdSchema.safeParse(rawEmailId);
    if (!emailId.success) throw new AnswerInputError("Invalid email ID");
    const question = validateAnswerQuestion(rawQuestion);
    const started = performance.now();
    if (options.signal?.aborted) return failure(emailId.data, question, "CANCELLED", started);
    if (this.active >= this.settings.concurrency) return failure(emailId.data, question, "BUSY", started);
    const deadline = AbortSignal.timeout(this.settings.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const telemetry = { modelCalls: 0 };
    this.active++;
    const run = this.run(emailId.data, question, !!options.bypassCache, signal, started, telemetry).finally(() => { this.active--; });
    let onAbort: () => void = () => {};
    const cancellation = new Promise<Diagnostics>(resolve => {
      onAbort = () => resolve({ ...failure(emailId.data, question, options.signal?.aborted ? "CANCELLED" : "TIMEOUT", started),
        modelCalls: telemetry.modelCalls });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try { return await Promise.race([run, cancellation]); }
    finally { signal.removeEventListener("abort", onAbort); }
  }

  private async run(emailId: string, question: string, bypassCache: boolean, signal: AbortSignal, started: number,
    telemetry: { modelCalls: number }): Promise<Diagnostics> {
    let scope: AnswerDocument | null = null;
    let result: RerankedAnswerEvidence | null = null;
    let model: AnswerRevision["model"] = null;
    let phase: Failure = "RETRIEVAL_FAILED";
    const timings = { retrievalMs: 0, generationMs: 0, verificationMs: 0, totalMs: 0 };
    let rejected: Diagnostics["rejected"] = [];

    try {
      scope = await this.repository.document(emailId);
      signal.throwIfAborted();
      if (!scope) throw new AnswerNotFound("Email document unavailable");
      result = await this.retrieval.search(scope, question, {}, signal);
      if (result.original.scope.emailId !== scope.emailId || result.original.scope.documentId !== scope.documentId) {
        throw new Error("Retrieved evidence belongs to another document");
      }
      signal.throwIfAborted();
      const ids = answerSourceIds(result);
      const includeCurrentThread = needsCurrentThread(result);
      const sources = result.coverageStatus === "NONE" && !includeCurrentThread ? { units: [], segments: [], financial: [], visuals: [] } :
        await this.repository.sources(scope, ids, result.original.financialRevision, includeCurrentThread);
      signal.throwIfAborted();
      const { atoms, conflicts } = buildAnswerAtoms(scope, result, sources);
      timings.retrievalMs = performance.now() - started;
      const supplementaryFailure = result.decomposition.some(run => !!run.error);
      if (!atoms.length && supplementaryFailure) throw new Error("Supplementary retrieval failed");
      const verificationStart = performance.now();
      const direct = atoms.filter(atom => atom.claim.claimType === "NUMERIC" || atom.claim.claimType === "EMAIL")
        .map((atom, index) => numberAnswerAtom(atom, index + 1));
      const verification = verifyClaims({ claims: direct.map(atom => atom.claim), missingInformation: [] }, direct, scope, sources);
      rejected = verification.rejected;
      timings.verificationMs = performance.now() - verificationStart;
      const narrative = atoms.filter(atom => atom.claim.claimType === "NARRATIVE");
      let excludedByBudget = new Set<string>();
      let modelWarning: string | null = null;
      let evidenceHash = sha256(canonical({ coverage: result.coverage, missing: result.missingEvidence, conflicts,
        visualEvidence: result.visualEvidence, retrievalConfig: result.original.config,
        direct: direct.map(({ claim, citation }) => ({ claim, citation })) }));
      const useModel = narrative.length > 0 && result.coverageStatus !== "NONE";
      const generationStart = performance.now();
      try {
        phase = "MODEL_UNAVAILABLE";
        if (useModel) model = await this.model.identify(signal);
        signal.throwIfAborted();
        phase = "CONTEXT_BUDGET";
        const prompt = model && fitAnswerPrompt(question, narrative, model.contextLength, model.outputTokens, direct.length);
        if (useModel && (!prompt || !prompt.atoms.length)) throw new Error("No whole evidence assertion fits the model context");
        if (prompt) {
          const included = new Set(prompt.atoms.map(atom => atom.requirementId));
          excludedByBudget = new Set(narrative.filter(atom => !included.has(atom.requirementId)).map(atom => atom.requirementId));
          evidenceHash = sha256(canonical([evidenceHash, prompt.evidenceHash]));
        }
        if (!bypassCache) {
          phase = "PERSISTENCE_FAILED";
          const cached = await this.repository.cached(scope, question, revisionFor(scope, result, evidenceHash, model, null));
          signal.throwIfAborted();
          if (cached) return { response: {
            ...cached, timings: { ...timings, totalMs: performance.now() - started },
          }, rejected: [], modelCalls: telemetry.modelCalls, cacheHit: true };
        }
        if (model && prompt) {
          phase = "MODEL_UNAVAILABLE";
          telemetry.modelCalls++;
          const raw = await this.model.generate(prompt.messages, model, signal);
          timings.generationMs = performance.now() - generationStart;
          signal.throwIfAborted();
          phase = "MODEL_OUTPUT_INVALID";
          const start = performance.now();
          const proposed = verifyClaims(parseGeneratedAnswer(raw), prompt.atoms, scope, sources);
          verification.accepted.push(...proposed.accepted);
          verification.citations.push(...proposed.citations);
          rejected.push(...proposed.rejected);
          timings.verificationMs += performance.now() - start;
        }
      } catch (error) {
        if (signal.aborted || phase === "PERSISTENCE_FAILED" || !verification.accepted.length) throw error;
        modelWarning = "Narrative answer generation could not be completed (" + phase + ").";
        timings.generationMs = performance.now() - generationStart;
      }
      const covered = new Set(verification.accepted.map(claim => claim.requirementId));
      const missingEvidence = unique(result.coverage.filter(requirement => !covered.has(requirement.id)).map(requirement => {
        const topic = result!.intent.topics[requirement.topicId - 1];
        const label = [topic.metricQuery || topic.clause, requirement.period, requirement.scope?.toLowerCase().replaceAll("_", " "),
          requirement.restated ? "restated" : null].filter(Boolean).join(", ");
        const reasons = conflicts.includes(requirement.id) ? ["CONFLICTING_SOURCE_ASSERTIONS"] :
          excludedByBudget.has(requirement.id) ? ["EVIDENCE_EXCLUDED_BY_CONTEXT_BUDGET"] : requirement.missing;
        return label + (reasons.length ? " (" + reasons.join(", ") + ")" : " (no verified claim)");
      }));
      if (result.visualEvidence.requestedVisualCoverageUnresolved) missingEvidence.push("The requested visual evidence could not be established.");
      if (result.intent.arithmetic) missingEvidence.push("The calculation requires independently verified operands.");
      const warnings = unique([
        ...verification.citations.flatMap(citation => citation.reviewWarnings),
        ...result.visualEvidence.relevantMissingPages.map(page => "Missing visual extraction on physical PDF page " + page + "."),
        ...(supplementaryFailure ? ["Some supplementary retrieval searches failed."] : []),
        ...(modelWarning ? [modelWarning] : []),
      ]);
      const status = !verification.accepted.length ? "INSUFFICIENT_EVIDENCE" : missingEvidence.length ? "PARTIAL" :
        verification.accepted.some(claim => claim.needsReview) || warnings.length ? "REVIEW_REQUIRED" : "SUPPORTED";
      const text = verification.accepted.length ? verification.accepted.map(claim =>
        claim.text + " [" + claim.evidenceIds[0] + "]").join("\n") : insufficient;
      const answer = [text, missingEvidence.length ? "Still unresolved: " + missingEvidence.join("; ") + "." : "",
        warnings.join(" ")].filter(Boolean).join("\n\n");
      const response: AnswerResponse = { emailId, question, status, answer, claims: verification.accepted, citations: verification.citations,
        missingEvidence, warnings, calculationAllowed: false, timings: { ...timings, totalMs: performance.now() - started } };
      phase = "PERSISTENCE_FAILED";
      signal.throwIfAborted();
      // A diagnostic bypass writes its own history entry and leaves the normal cache identity intact.
      const saved = await this.repository.persist(scope, response,
        revisionFor(scope, result, evidenceHash, model, bypassCache || supplementaryFailure || modelWarning || rejected.length ? randomUUID() : null), signal);
      return { response: { ...saved, timings: { ...timings, totalMs: performance.now() - started } },
        rejected, modelCalls: telemetry.modelCalls, cacheHit: false };
    } catch (error) {
      if (error instanceof AnswerNotFound) throw error;
      if (signal.aborted) throw signal.reason;
      const failed = failure(emailId, question, phase, started);
      failed.modelCalls = telemetry.modelCalls;
      failed.rejected = rejected;
      failed.response.timings = { ...timings, totalMs: performance.now() - started };
      if (scope && phase !== "PERSISTENCE_FAILED") {
        try {
          failed.response = await this.repository.persist(scope, failed.response,
            revisionFor(scope, result, sha256(phase), model, randomUUID()), signal);
        } catch { /* A technical failure remains a failure when its audit record cannot be saved. */ }
      }
      return failed;
    }
  }

  async history(emailId: string, limit: number, offset: number) {
    const scope = await this.repository.document(emailId);
    return scope ? this.repository.history(scope, limit, offset) : null;
  }

  async detail(emailId: string, answerId: string) {
    const scope = await this.repository.document(emailId);
    return scope ? this.repository.detail(scope, answerId) : null;
  }
}
