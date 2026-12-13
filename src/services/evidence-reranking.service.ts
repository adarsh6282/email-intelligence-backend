import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { evidenceRerankingConfig, type EvidenceRerankingOptions } from "../config/evidence-reranking";
import type { EmbeddingScope } from "../repositories/embedding.repository";
import { scoreEvidence, type EvidenceCandidate, type EvidenceMatch, type HybridEvidenceHit } from "../utils/evidence-reranking";
import { analyzeFinancialQuery, decomposeFinancialQuery, normalizeFinancialText } from "../utils/financial-query-analysis";
import type { SourceUnitLookup } from "../utils/numeric-evidence";
import { reciprocalRankFusion } from "../utils/reciprocal-rank-fusion";
import { HybridSearchService } from "./hybrid-search.service";

type HybridRun = Awaited<ReturnType<HybridSearchService["search"]>>;
type PreparedHybrid = Awaited<ReturnType<HybridSearchService["prepare"]>>;
type Options = ReturnType<typeof evidenceRerankingConfig>;
type ScoredEvidence = ReturnType<typeof scoreEvidence> & { rerankedPosition: number };
type Supplement = { query: string; hits: HybridEvidenceHit[] };

function evidenceIdentity(hit: HybridEvidenceHit) {
  return {
    chunkKey: hit.chunkKey, content: hit.content, contentSha256: hit.contentSha256, documentId: hit.documentId,
    revision: hit.revision, financialRevision: hit.financialRevision, evidence: hit.evidence,
    financialEvidence: hit.financialEvidence, type: hit.type, pageNumbers: hit.pageNumbers, sourceUnitIds: hit.sourceUnitIds,
    needsReview: hit.needsReview, threadSegmentId: hit.threadSegmentId, visualExtractionId: hit.visualExtractionId,
  };
}

function candidatePool(original: HybridRun, supplements: Supplement[], limit: number) {
  const candidates = new Map<string, EvidenceCandidate>();
  const originalRanks = new Map(original.results.map((hit, index) => [hit.chunkId, { hit, rank: index + 1 }]));
  function include(hit: HybridEvidenceHit, query: string) {
    if (hit.documentId !== original.scope.documentId || hit.revision !== original.chunkRevision ||
        hit.financialRevision !== original.financialRevision) throw new Error("Reranking received stale or unrelated evidence");
    const baseline = originalRanks.get(hit.chunkId);
    const existing = candidates.get(hit.chunkId);
    const preferred = baseline?.hit ?? existing?.hit ?? hit;
    if (preferred !== hit && !isDeepStrictEqual(evidenceIdentity(preferred), evidenceIdentity(hit))) {
      throw new Error("Conflicting evidence for reranking candidate " + hit.chunkId);
    }
    if (existing) {
      if (!existing.retrievalQueries.includes(query)) existing.retrievalQueries.push(query);
    } else if (candidates.size < limit) {
      const origins = baseline && query !== original.query ? [original.query, query] : [query];
      candidates.set(hit.chunkId, { hit: preferred, retrievalQueries: origins, originalHybridRank: baseline?.rank ?? null });
    }
  }
  const reserved = supplements.some(supplement => supplement.hits.length) ? Math.ceil(limit / 2) : limit;
  for (const hit of original.results.slice(0, reserved)) include(hit, original.query);
  // Give every decomposed query a chance to supply evidence before filling the pool by rank.
  const remainder = [{ query: original.query, hits: original.results.slice(reserved) }, ...supplements];
  const depth = Math.max(...remainder.map(entry => entry.hits.length));
  for (let index = 0; index < depth; index++) {
    for (const entry of remainder) {
      const hit = entry.hits[index];
      if (hit) include(hit, entry.query);
    }
  }
  return [...candidates.values()];
}

function factKeys(candidate: ScoredEvidence, match: EvidenceMatch) {
  const identity = JSON.stringify([match.requirementId, match.observedPeriods, match.observedScopes, match.value]);
  const excerpt = normalizeFinancialText(match.excerpt);
  return [
    ...(match.financialSourceId ? [JSON.stringify(["cell", match.financialSourceId, identity])] : []),
    JSON.stringify(["hash", candidate.hit.contentSha256, excerpt, identity]),
    ...match.sourceIds.map(id => JSON.stringify(["source", id, excerpt, identity])),
  ];
}

function selectEvidence(ranked: ScoredEvidence[], topK: number) {
  const selected: ScoredEvidence[] = [];
  const covered = new Set<string>();
  const seen = new Set<string>();
  const matches = (candidate: ScoredEvidence) => candidate.matches.filter(match => match.potential);
  const novel = (candidate: ScoredEvidence) => matches(candidate).filter(match =>
    !factKeys(candidate, match).some(key => seen.has(key)));
  function select(candidate: ScoredEvidence) {
    selected.push(candidate);
    for (const match of matches(candidate)) {
      covered.add(match.requirementId);
      for (const key of factKeys(candidate, match)) seen.add(key);
    }
  }

  const available = ranked.filter(candidate => candidate.potentialAnswerBearing);
  while (selected.length < topK) {
    let best: ScoredEvidence | undefined;
    let most = 0;
    for (const candidate of available) {
      const count = new Set(novel(candidate).filter(match => !covered.has(match.requirementId)).map(match => match.requirementId)).size;
      if (count > most) { best = candidate; most = count; }
    }
    if (!best) break;
    select(best);
  }
  const contextSeen = new Set<string>();
  for (const candidate of ranked) {
    if (selected.length >= topK) break;
    if (!candidate.relevant || selected.includes(candidate)) continue;
    if (candidate.potentialAnswerBearing) {
      if (novel(candidate).length) select(candidate);
      continue;
    }
    // Context can explain the result, but repeating a heading does not add evidence.
    const keys = candidate.matches.filter(match => match.subject.exact && !match.questionEcho).map(match =>
      JSON.stringify([normalizeFinancialText(match.excerpt), match.observedPeriods, match.observedScopes]));
    if (!keys.length || keys.every(key => contextSeen.has(key))) continue;
    keys.forEach(key => contextSeen.add(key));
    select(candidate);
  }
  return selected.map((candidate, index) => ({ ...candidate, selectionPosition: index + 1 }));
}

export class EvidenceRerankingService {
  constructor(private readonly hybrid: Pick<HybridSearchService, "prepare"> = new HybridSearchService()) {}

  async prepare(scope: EmbeddingScope, options: EvidenceRerankingOptions = {}) {
    const config = evidenceRerankingConfig(options);
    const retrieval = await this.hybrid.prepare(scope, {
      finalTopK: config.candidateK,
      ...(config.candidateK > 40 && { keywordTopK: config.candidateK, vectorTopK: config.candidateK }),
    });
    return {
      verificationMs: retrieval.verificationMs,
      search: (query: string, signal?: AbortSignal) => this.run(retrieval, analyzeFinancialQuery(query), config, signal),
    };
  }

  async search(scope: EmbeddingScope, query: string, options: EvidenceRerankingOptions = {}, signal?: AbortSignal) {
    const intent = analyzeFinancialQuery(query);
    signal?.throwIfAborted();
    const prepared = await this.prepare(scope, options);
    return prepared.search(intent.originalQuery, signal);
  }

  rerank(original: HybridRun, options: EvidenceRerankingOptions = {}, supplements: Supplement[] = [],
    lookup: SourceUnitLookup = () => undefined) {
    return this.rank(original, analyzeFinancialQuery(original.query), evidenceRerankingConfig(options), supplements, lookup);
  }

  private async run(retrieval: PreparedHybrid, intent: ReturnType<typeof analyzeFinancialQuery>, config: Options, signal?: AbortSignal) {
    const start = performance.now();
    const original = await (signal ? retrieval.search(intent.originalQuery, signal) : retrieval.search(intent.originalQuery));
    const supplements: Supplement[] = [];
    const decomposition: { query: string; matched: number | null; elapsedMs: number; error?: string }[] = [];
    for (const query of decomposeFinancialQuery(intent, config.maxAdditionalSearches)) {
      signal?.throwIfAborted();
      const queryStart = performance.now();
      try {
        const response = await retrieval.searchKeyword(query);
        const hits = reciprocalRankFusion([], response.results, original.config).map(rank => {
          const hit = response.results[rank.keywordRank! - 1]!;
          return { ...hit, ...rank, financialRevision: original.financialRevision };
        });
        supplements.push({ query, hits });
        decomposition.push({ query, matched: response.matchedCount, elapsedMs: performance.now() - queryStart });
      } catch (error) {
        signal?.throwIfAborted();
        decomposition.push({ query, matched: null, elapsedMs: performance.now() - queryStart,
          error: error instanceof Error ? error.message : String(error) });
      }
    }
    signal?.throwIfAborted();
    const retrievalDurationMs = performance.now() - start;
    return { original, ...this.rank(original, intent, config, supplements, retrieval.sourceUnit), decomposition, retrievalDurationMs,
      verificationMs: retrieval.verificationMs };
  }

  private rank(original: HybridRun, intent: ReturnType<typeof analyzeFinancialQuery>, config: Options, supplements: Supplement[],
    lookup: SourceUnitLookup) {
    const start = performance.now();
    const reranked = candidatePool(original, supplements, config.candidateK)
      .map(candidate => scoreEvidence(candidate, intent, config.weights, lookup))
      .sort((a, b) => b.score - a.score ||
        (a.originalHybridRank ?? Infinity) - (b.originalHybridRank ?? Infinity) ||
        (a.hit.chunkId < b.hit.chunkId ? -1 : Number(a.hit.chunkId > b.hit.chunkId)))
      .map((candidate, index) => ({ ...candidate, rerankedPosition: index + 1 }));
    const selected = selectEvidence(reranked, config.topK);
    const coverage = intent.requirements.map(requirement => {
      const matched = reranked.flatMap(candidate => candidate.matches.filter(match => match.requirementId === requirement.id));
      const subjectMatches = matched.filter(match => match.subject.exact && !match.questionEcho);
      const periodMatches = subjectMatches.filter(match => match.period === "EXACT" || match.period === "NOT_REQUESTED");
      const scopedMatches = periodMatches.filter(match => match.scope === "EXACT" || match.scope === "NOT_REQUESTED");
      const evidenceIds = selected.filter(candidate => candidate.matches.some(match => match.requirementId === requirement.id && match.potential))
        .map(candidate => candidate.hit.chunkId);
      const numeric = ["amount", "numeric", "percentage", "ratio", "chart"].includes(intent.topics[requirement.topicId - 1]!.kind);
      const missing: string[] = [];
      if (!evidenceIds.length) {
        if (!subjectMatches.length) missing.push("NO_MATCHING_SUBJECT_EVIDENCE");
        if (requirement.period && !periodMatches.length) missing.push("MISSING_REQUESTED_PERIOD");
        if (requirement.scope && !scopedMatches.length) missing.push("MISSING_REQUESTED_SCOPE");
        if (requirement.restated && !scopedMatches.some(match => match.restatement === "EXACT")) missing.push("MISSING_RESTATEMENT_CONTEXT");
        if (intent.pageRanges.length && !scopedMatches.some(match => match.page)) missing.push("MISSING_REQUESTED_PAGE");
        if (intent.units.length && !scopedMatches.some(match => match.unit)) missing.push("MISSING_REQUESTED_UNIT");
        if (numeric && !scopedMatches.some(match => match.measurement || match.value && intent.topics[requirement.topicId - 1]?.kind === "chart")) {
          missing.push("MISSING_RELEVANT_NUMERIC_VALUE");
        }
        if (scopedMatches.some(match => match.value && !match.association)) missing.push("MISSING_SOURCE_BACKED_NUMERIC_ASSOCIATION");
        if (periodMatches.some(match => match.scope === "POSSIBLE") && !scopedMatches.length) {
          missing.push("MISSING_EXPLICIT_SCOPE_HEADER_FOR_PERIOD");
        }
        if (matched.some(match => match.questionEcho)) missing.push("QUESTION_REPETITION");
        if (subjectMatches.length) missing.push("UNRESOLVED_EVIDENCE_ASSOCIATION");
      }
      return { ...requirement, evidenceIds, missing, covered: evidenceIds.length > 0 };
    });
    const missingVisualPages = original.diagnostics.missingVisualPages;
    const relevantMissingVisualPages = missingVisualPages.filter(page =>
      selected.some(candidate => candidate.hit.pageNumbers.includes(page)) ||
      intent.pageRanges.some(range => page >= range.first && page <= range.last));
    const visualRequested = intent.topics.some(topic => topic.kind === "chart") ||
      /\b(?:chart|figure\s+\d+|rotated (?:financial )?(?:table|statement))\b/i.test(intent.originalQuery);
    const requestedVisualCoverageUnresolved = visualRequested &&
      !selected.some(candidate => candidate.matches.some(match => match.potential && match.approximate));
    const covered = coverage.filter(requirement => requirement.covered).length;
    const coverageStatus = covered === 0 ? "NONE" as const : covered === coverage.length ? "ALL_POTENTIAL" as const : "PARTIAL" as const;
    const missingEvidence = [...new Set([
      ...coverage.flatMap(requirement => requirement.missing),
      ...(intent.arithmetic ? ["NO_VERIFIED_CALCULATION_INPUTS"] : []),
      ...(relevantMissingVisualPages.length ? ["MISSING_VISUAL_EVIDENCE"] : []),
    ])];
    return { intent, reranked, selected, coverage, coverageStatus, missingEvidence, relevantMissingVisualPages,
      visualEvidence: { documentMissingPages: missingVisualPages, relevantMissingPages: relevantMissingVisualPages,
        requestedVisualCoverageUnresolved },
      status: coverageStatus === "ALL_POTENTIAL" && !intent.arithmetic
        ? "POTENTIAL_EVIDENCE" as const : "INSUFFICIENT_EVIDENCE" as const,
      verifiedCalculationInputCount: 0,
      rerankingDurationMs: performance.now() - start };
  }
}
