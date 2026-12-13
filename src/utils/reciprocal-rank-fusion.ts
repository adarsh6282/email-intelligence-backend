import { hybridRetrievalDefaults, validateRrfConfig, type RrfConfig } from "../config/hybrid-retrieval";

interface RankedHit { chunkId: string }
interface VectorHit extends RankedHit { similarity: number }
interface KeywordHit extends RankedHit { score: number }

function byFirstRank<T extends RankedHit>(ranking: readonly T[], score: (hit: T) => number) {
  if (!Array.isArray(ranking)) throw new Error("Expected a ranked array");
  const ranks = new Map<string, { rank: number; score: number }>();
  for (const [index, hit] of ranking.entries()) {
    if (!hit || typeof hit.chunkId !== "string" || !hit.chunkId.trim() || hit.chunkId.trim() !== hit.chunkId ||
        !Number.isFinite(score(hit))) throw new Error("Invalid ranked chunk or score");
    // The first occurrence contributes at its original position in the channel.
    if (!ranks.has(hit.chunkId)) ranks.set(hit.chunkId, { rank: index + 1, score: score(hit) });
  }
  return ranks;
}

export interface FusedRank {
  chunkId: string;
  rrfScore: number;
  vectorRank: number | null;
  keywordRank: number | null;
  vectorSimilarity: number | null;
  keywordScore: number | null;
  retrievalSource: "VECTOR" | "KEYWORD" | "BOTH";
}

export function reciprocalRankFusion(
  vector: readonly VectorHit[],
  keyword: readonly KeywordHit[],
  config: RrfConfig = hybridRetrievalDefaults,
): FusedRank[] {
  validateRrfConfig(config);
  const vectorRanks = byFirstRank(vector, hit => hit.similarity);
  const keywordRanks = byFirstRank(keyword, hit => hit.score);
  const ids = new Set([...vectorRanks.keys(), ...keywordRanks.keys()]);
  return [...ids].map((chunkId): FusedRank => {
    const v = vectorRanks.get(chunkId);
    const k = keywordRanks.get(chunkId);
    return {
      chunkId,
      rrfScore: (v ? config.vectorWeight / (config.rrfConstant + v.rank) : 0) +
        (k ? config.keywordWeight / (config.rrfConstant + k.rank) : 0),
      vectorRank: v?.rank ?? null,
      keywordRank: k?.rank ?? null,
      vectorSimilarity: v?.score ?? null,
      keywordScore: k?.score ?? null,
      retrievalSource: v && k ? "BOTH" : v ? "VECTOR" : "KEYWORD",
    };
  }).sort((a, b) => b.rrfScore - a.rrfScore || (a.chunkId < b.chunkId ? -1 : Number(a.chunkId > b.chunkId)));
}
