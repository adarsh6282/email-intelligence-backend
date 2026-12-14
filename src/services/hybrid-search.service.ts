import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { hybridRetrievalConfig, type HybridRetrievalConfig } from "../config/hybrid-retrieval";
import type { EmbeddingScope } from "../repositories/embedding.repository";
import { VectorSearchRepository } from "../repositories/vector-search.repository";
import { parseKeywordQuery } from "../utils/keyword-query";
import { reciprocalRankFusion } from "../utils/reciprocal-rank-fusion";
import { KeywordSearchService } from "./keyword-search.service";

type VectorHit = Awaited<ReturnType<VectorSearchRepository["search"]>>[number];
type Channel = "VECTOR" | "KEYWORD";

export class HybridRetrievalError extends AggregateError {
  constructor(readonly failedChannels: Channel[], reasons: unknown[]) {
    super(reasons, "Hybrid retrieval failed in " + failedChannels.join(" and ") + ": " +
      reasons.map(reason => reason instanceof Error ? reason.message : String(reason)).join("; "));
    this.name = "HybridRetrievalError";
  }
}

function validateQuery(query: string) {
  if (typeof query !== "string" || !/[\p{L}\p{N}]/u.test(query)) throw new Error("Supply a nonempty search query");
  parseKeywordQuery(query);
  return query.trim();
}

async function timed<T>(retrieve: () => Promise<T>) {
  const start = performance.now();
  const result = await retrieve();
  return { result, durationMs: performance.now() - start };
}

type Evidence = Omit<VectorHit, "similarity">;
function evidenceFrom(hit: Evidence): Evidence {
  const { chunkId, documentId, revision, chunkKey, contentSha256, content, type, pageNumbers, sourceUnitIds,
    threadSegmentId, visualExtractionId, needsReview, evidence, financialEvidence, verifiedCalculationInput } = hit;
  return { chunkId, documentId, revision, chunkKey, contentSha256, content, type, pageNumbers, sourceUnitIds,
    threadSegmentId, visualExtractionId, needsReview, evidence, financialEvidence, verifiedCalculationInput };
}

export class HybridSearchService {
  constructor(
    private readonly keyword: Pick<KeywordSearchService, "prepare"> = new KeywordSearchService(),
    private readonly vector: Pick<VectorSearchRepository, "search"> = new VectorSearchRepository(),
  ) {}

  async prepare(scope: EmbeddingScope, overrides: Partial<HybridRetrievalConfig> = {}) {
    return this.prepareVerified(scope, hybridRetrievalConfig(overrides));
  }

  async search(scope: EmbeddingScope, query: string, overrides: Partial<HybridRetrievalConfig> = {}) {
    const start = performance.now();
    const text = validateQuery(query);
    const prepared = await this.prepare(scope, overrides);
    const result = await prepared.search(text);
    return { ...result, totalDurationMs: performance.now() - start };
  }

  private async prepareVerified(scope: EmbeddingScope, config: HybridRetrievalConfig) {
    const verificationStart = performance.now();
    const verifiedScope = { ...scope };
    const prepared = await this.keyword.prepare(verifiedScope);
    if (!prepared) throw new Error("Document is not available in the supplied email scope");
    const { manifest } = prepared;
    if (manifest.documentId !== verifiedScope.documentId) throw new Error("Verified manifest belongs to another document");
    const verificationMs = performance.now() - verificationStart;
    const searchKeyword = (query: string) => prepared.search(query, {
      config: config.keywordConfiguration, limit: config.keywordTopK,
    });
    return {
      verificationMs,
      searchKeyword,
      sourceUnit: prepared.sourceUnit,
      search: async (query: string, signal?: AbortSignal) => {
        const start = performance.now();
        signal?.throwIfAborted();
        const text = validateQuery(query);
        const [vector, keyword] = await Promise.allSettled([
          timed(async () => {
            const hits = await this.vector.search({ ...verifiedScope, revision: manifest.revision }, text, config.vectorTopK, signal, manifest.embedding);
            for (const hit of hits) prepared.assertEvidence(hit);
            return hits;
          }),
          timed(() => searchKeyword(text)),
        ]);
        signal?.throwIfAborted();
        if (vector.status === "rejected" || keyword.status === "rejected") {
          const channels: Channel[] = [];
          const reasons: unknown[] = [];
          if (vector.status === "rejected") { channels.push("VECTOR"); reasons.push(vector.reason); }
          if (keyword.status === "rejected") { channels.push("KEYWORD"); reasons.push(keyword.reason); }
          throw new HybridRetrievalError(channels, reasons);
        }

        const vectorHits = vector.value.result;
        const keywordHits = keyword.value.result.results;
        const evidence = new Map<string, Evidence>();
        for (const hit of [...vectorHits, ...keywordHits]) {
          if (hit.documentId !== verifiedScope.documentId || hit.revision !== manifest.revision ||
              hit.evidence?.financialRevision !== manifest.financialRevision) throw new Error("Hybrid candidate has out-of-scope or stale evidence");
          const current = evidenceFrom(hit);
          const prior = evidence.get(hit.chunkId);
          if (prior && !isDeepStrictEqual(prior, current)) throw new Error("Conflicting evidence for chunk " + hit.chunkId);
          evidence.set(hit.chunkId, current);
        }
        const lexicalEvidence = new Map<string, typeof keywordHits[number]>();
        for (const hit of keywordHits) if (!lexicalEvidence.has(hit.chunkId)) lexicalEvidence.set(hit.chunkId, hit);
        const ranking = reciprocalRankFusion(vectorHits, keywordHits, config);
        const results = ranking.slice(0, config.finalTopK).map(rank => ({
          ...evidence.get(rank.chunkId)!,
          ...rank,
          financialRevision: manifest.financialRevision,
          matchedTerms: lexicalEvidence.get(rank.chunkId)?.matchedTerms ?? [],
          matchedFinancialSourceIds: lexicalEvidence.get(rank.chunkId)?.matchedFinancialSourceIds ?? [],
        }));
        const hasVector = results.some(hit => hit.vectorRank !== null);
        const hasKeyword = results.some(hit => hit.keywordRank !== null);

        return {
          query: text,
          scope: { ...verifiedScope },
          chunkRevision: manifest.revision,
          chunkOutputHash: manifest.outputHash,
          financialRevision: manifest.financialRevision,
          config: { ...config },
          status: "COMPLETE" as const,
          diagnostics: {
            vectorCandidateCount: vectorHits.length,
            keywordCandidateCount: keywordHits.length,
            keywordMatchCount: keyword.value.result.matchedCount,
            mergedCandidateCount: ranking.length,
            overlap: ranking.filter(hit => hit.retrievalSource === "BOTH").length,
            bothChannelsContributed: hasVector && hasKeyword,
            finalResultCount: results.length,
            reviewResultCount: results.filter(hit => hit.needsReview).length,
            missingVisualPages: [...manifest.coverage.missingVisualPages],
          },
          verificationMs,
          vectorMs: vector.value.durationMs,
          keywordMs: keyword.value.durationMs,
          totalDurationMs: performance.now() - start,
          vector: vectorHits,
          keyword: keywordHits,
          results,
        };
      },
    };
  }
}
