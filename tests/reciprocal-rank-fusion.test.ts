import { describe, expect, it } from "vitest";
import { hybridRetrievalConfig, hybridRetrievalDefaults } from "../src/config/hybrid-retrieval";
import { reciprocalRankFusion } from "../src/utils/reciprocal-rank-fusion";

const vector = (chunkId: string, similarity = 0.8) => ({ chunkId, similarity });
const keyword = (chunkId: string, score = 12) => ({ chunkId, score });

describe("weighted reciprocal rank fusion", () => {
  it("scores one-based ranks and retains each original channel's score", () => {
    const results = reciprocalRankFusion([vector("a"), vector("b", -0.05)], [keyword("b", 1500), keyword("c")]);
    expect(results).toEqual([
      { chunkId: "b", rrfScore: 1 / 62 + 1 / 61, vectorRank: 2, keywordRank: 1, vectorSimilarity: -0.05,
        keywordScore: 1500, retrievalSource: "BOTH" },
      { chunkId: "a", rrfScore: 1 / 61, vectorRank: 1, keywordRank: null, vectorSimilarity: 0.8,
        keywordScore: null, retrievalSource: "VECTOR" },
      { chunkId: "c", rrfScore: 1 / 62, vectorRank: null, keywordRank: 2, vectorSimilarity: null,
        keywordScore: 12, retrievalSource: "KEYWORD" },
    ]);
  });

  it("counts a repeated chunk once using the first occurrence's original rank and score", () => {
    const results = reciprocalRankFusion([vector("b", 0.3), vector("b", 0.9), vector("c")],
      [keyword("b", 1), keyword("b", 99), keyword("a")]);
    expect(results.map(row => [row.chunkId, row.vectorRank, row.keywordRank])).toEqual([["b", 1, 1], ["a", null, 3], ["c", 3, null]]);
    expect(results[0]).toMatchObject({ rrfScore: 2 / 61, vectorSimilarity: 0.3, keywordScore: 1 });
  });

  it("handles two empty rankings and applies only the nonempty ranking", () => {
    expect(reciprocalRankFusion([], [])).toEqual([]);
    expect(reciprocalRankFusion([], [keyword("a")])[0]).toMatchObject({ retrievalSource: "KEYWORD", rrfScore: 1 / 61 });
  });

  it("applies weights and breaks equal scores by chunk ID irrespective of channel", () => {
    expect(reciprocalRankFusion([vector("z")], [keyword("a")]).map(hit => hit.chunkId)).toEqual(["a", "z"]);
    const config = hybridRetrievalConfig({ rrfConstant: 2, vectorWeight: 3, keywordWeight: 0.5 });
    expect(reciprocalRankFusion([vector("z")], [keyword("a")], config).map(hit => hit.rrfScore)).toEqual([1, 0.5 / 3]);
  });

  it("validates rankings and the RRF configuration even on empty results", () => {
    expect(() => reciprocalRankFusion([vector(" ")], [])).toThrow("ranked chunk");
    expect(() => reciprocalRankFusion([], [keyword("x", Infinity)])).toThrow("ranked chunk");
    expect(() => reciprocalRankFusion([vector("x"), vector("x", NaN)], [])).toThrow("ranked chunk");
    expect(() => reciprocalRankFusion([], [], { ...hybridRetrievalDefaults, rrfConstant: 0 })).toThrow("rrfConstant");
  });
});

it("uses the requested configurable defaults and validates each parameter", () => {
  expect(hybridRetrievalConfig()).toEqual({
    vectorTopK: 40, keywordTopK: 40, finalTopK: 20, rrfConstant: 60, vectorWeight: 1, keywordWeight: 1,
    keywordConfiguration: "simple",
  });
  expect(hybridRetrievalConfig({ keywordConfiguration: "english" }).keywordConfiguration).toBe("english");
  for (const config of [{ vectorTopK: 0 }, { keywordTopK: 51 }, { finalTopK: 1.1 }, { rrfConstant: Infinity },
    { vectorWeight: -1 }, { keywordWeight: NaN }]) {
    expect(() => hybridRetrievalConfig(config)).toThrow();
  }
  expect(() => hybridRetrievalConfig({ keywordConfiguration: "unknown" as "english" })).toThrow("keywordConfiguration");
});
