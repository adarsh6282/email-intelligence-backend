import { Client } from "pg";
import { prisma } from "../config/database";
import { chunkingConfig, supplementalCheckpoint } from "../config/chunking";
import { databaseUrl } from "../config/workspace-profile";
import { workspaceWriteLock } from "../config/workspace-write-lease";
import { preparationStates, type DocumentProcessingService } from "./document-processing.service";
import { PipelineArtifactsService } from "./pipeline-artifacts.service";
import { AnswerReadinessService } from "./answer-readiness.service";

type PreparationStage = typeof preparationStates[number];
type Artifacts = Pick<PipelineArtifactsService, "inspect" | "extract" | "normalize" | "quality" | "visualsAndRecovery" |
  "financial" | "thread" | "validate" | "chunks" | "embed" | "verifyIndex">;
export class PipelineBusy extends Error {}

export async function prepareDocument(emailId: string, stages: Artifacts,
  checkpoint: (stage: PreparationStage) => Promise<void>, signal: AbortSignal) {
  const enter = async (stage: PreparationStage) => { signal.throwIfAborted(); await checkpoint(stage); signal.throwIfAborted(); };
  await enter("EXTRACTING");
  const document = await stages.inspect(emailId);
  await stages.extract(emailId, document, signal);
  await enter("CLEANING");
  await stages.normalize(document, signal);
  signal.throwIfAborted();
  await stages.quality(emailId, document);
  await stages.visualsAndRecovery(emailId, document, signal);
  signal.throwIfAborted();
  await stages.financial(emailId);
  signal.throwIfAborted();
  await stages.thread(emailId);
  await enter("VALIDATING");
  const report = await stages.validate(emailId, document);
  if (!report.retrievalEligible || !report.financialRevision) throw new Error("Document validation blocks retrieval");
  await enter("CHUNKING");
  await stages.chunks(emailId, report, signal);
  await enter("EMBEDDING");
  const persisted = await stages.embed(emailId, signal);
  await enter("INDEXING");
  const verified = await stages.verifyIndex(emailId, signal);
  if (verified.documentId !== document.id || verified.revision !== chunkingConfig.revision || !verified.manifestPath ||
      !verified.coverage.complete || verified.coverage.verified < 1 || verified.coverage.verified !== verified.coverage.eligible ||
      verified.outputHash !== persisted.outputHash || verified.chunkOutputHash !== persisted.chunkOutputHash) {
    throw new Error("Committed index does not cover the selected document and chunk revision");
  }
  await enter("READY");
  return { status: "READY" as const, documentId: document.id, indexedChunks: verified.coverage.verified };
}

export async function withPipelineLease<T>(emailId: string, parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>) {
  const connection = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000, query_timeout: 5000 });
  const lost = new AbortController();
  connection.on("error", error => lost.abort(error));
  connection.on("end", () => lost.abort());
  const signal = parent ? AbortSignal.any([parent, lost.signal]) : lost.signal;
  try {
    signal.throwIfAborted();
    await connection.connect();
    const { rows } = await connection.query<{ locked: boolean }>(
      "SELECT CASE WHEN pg_try_advisory_lock_shared(hashtextextended($2, 0)) " +
      "THEN pg_try_advisory_lock(hashtextextended($1, 0)) ELSE false END AS locked",
      ["document-pipeline:" + emailId, workspaceWriteLock]);
    if (!rows[0]?.locked) throw new PipelineBusy("An active worker holds the document pipeline lease");
    signal.throwIfAborted();
    return await work(signal);
  } finally {
    await connection.end();
  }
}

export class DocumentPipelineService {
  constructor(private readonly ingestion: Pick<DocumentProcessingService, "processEmail">,
    private readonly artifacts: Artifacts = new PipelineArtifactsService()) {}

  run(emailId: string, queueJobId: string, parent?: AbortSignal) {
    return withPipelineLease(emailId, parent, async signal => {
      const job = await prisma.processingJob.findUniqueOrThrow({ where: { emailId } });
      if (job.error === supplementalCheckpoint) throw new Error("Resume the supplemental evidence command for this document");
      if (job.queueJobId !== queueJobId) throw new Error("Pipeline job identity mismatch");
      const where = { emailId, queueJobId };
      // An explicit resume can reopen a failed preparation after its last committed checkpoint.
      if (job.status === "FAILED" && job.error?.startsWith("PIPELINE_")) {
        const reset = await prisma.processingJob.updateMany({
          where: { ...where, status: "FAILED", error: job.error }, data: { status: "STORED", error: null },
        });
        if (reset.count !== 1) throw new Error("Pipeline job changed during resume");
      }
      let stage = "INGESTION";
      try {
        const ingested = await this.ingestion.processEmail(emailId, queueJobId);
        signal.throwIfAborted();
        if (!preparationStates.some(status => status === ingested.status)) return { status: ingested.status };
        stage = "CHECKPOINT";
        if (ingested.status === "STORED" || ingested.status === "READY") {
          const ready = await new AnswerReadinessService().inspect(emailId, { queueJobId });
          if (ready.status === "READY") {
            const document = await this.artifacts.inspect(emailId);
            if (document.id !== ready.documentId) throw new Error("Ready checkpoint is scoped to another document");
            signal.throwIfAborted();
            if (ingested.status !== "READY") {
              const marked = await prisma.processingJob.updateMany({ where: { ...where, status: ingested.status },
                data: { status: "READY", error: null } });
              if (marked.count !== 1) throw new Error("Pipeline job changed at readiness");
            }
            return ready;
          }
          if (ingested.status === "READY" || ready.status === "BLOCKED") throw new Error("Committed readiness checkpoint failed verification");
        }
        let current = ingested.status as PreparationStage;
        return await prepareDocument(emailId, this.artifacts, async next => {
          stage = next;
          if (preparationStates.indexOf(next) < preparationStates.indexOf(current)) return;
          const updated = await prisma.processingJob.updateMany({ where: { ...where, status: current }, data: { status: next, error: null } });
          if (updated.count !== 1) throw new Error("Pipeline job changed during processing");
          current = next;
        }, signal);
      } catch (error) {
        if (stage !== "INGESTION" && !signal.aborted) {
          await prisma.processingJob.updateMany({
            where: { ...where, status: { in: preparationStates.filter(state => state !== "READY") } },
            data: { error: "PIPELINE_" + stage + "_FAILED" },
          });
        }
        throw error;
      }
    });
  }
}
