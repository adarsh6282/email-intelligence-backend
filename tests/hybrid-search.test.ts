import { describe, expect, it, vi } from "vitest";
import { chunkingConfig, supplementalChunkRevision } from "../src/config/chunking";
import { presentSearchRow, VectorSearchRepository } from "../src/repositories/vector-search.repository";
import { HybridSearchService } from "../src/services/hybrid-search.service";
import type { KeywordSearchService } from "../src/services/keyword-search.service";
import type { EmbeddingService } from "../src/services/embedding.service";
import { parseKeywordQuery } from "../src/utils/keyword-query";

vi.mock("../src/config/database", () => ({ prisma: {} }));

type Prepared = NonNullable<Awaited<ReturnType<KeywordSearchService["prepare"]>>>;
type VectorHit = Awaited<ReturnType<VectorSearchRepository["search"]>>[number];
type KeywordResponse = Awaited<ReturnType<Prepared["search"]>>;
const scope = { emailId: "00000000-0000-0000-0000-000000000011", documentId: "00000000-0000-0000-0000-000000000012" };
const model = { model: "nomic-embed-text:v1.5", digest: "a".repeat(64), dimensions: 768 };
const revision = chunkingConfig.revision;
const financialRevision = "financial-v6";

function row(chunkId: string) {
  return { ...scope, chunkId, revision, chunkKey: "key-" + chunkId, contentSha256: "hash-" + chunkId,
    content: "Expenditure", type: "TABLE" as const, pageNumbers: [143], sourceUnitIds: ["unit"],
    threadSegmentId: null, visualExtractionId: null, needsReview: true,
    evidenceJson: JSON.stringify({ financialRevision, sourceSha256: "source-hash", financialCells: [{
      sourceUnitId: "unit", rawValue: "(42)", measurementType: "MONETARY", currency: "GBP", scale: "1000000",
      columnHeaders: ["Departmental Group", "2023-24 (Restated)"], rowHeaders: ["Total net expenditure"],
      headerUnitIds: ["header"], contextUnitIds: ["context"], context: [{ id: "context", text: "Figure subject to review" }],
      reviewReasons: ["Unconfirmed table continuation"], calculationStatus: "RESTRICTED", verifiedCalculationInput: false,
    }] }) };
}

const vectorHit = (id: string) => presentSearchRow({ ...row(id), similarity: 0.8 });
const keywordHit = (id: string) => presentSearchRow({ ...row(id), score: 2, matchedTerms: ["expenditure"],
  matchedFinancialSourceIds: ["unit"] });
const keywordResponse = (results: KeywordResponse["results"]): KeywordResponse => ({
  originalQuery: "expenditure", config: "simple", parsed: parseKeywordQuery("expenditure"),
  results, returnedCount: results.length, matchedCount: results.length, databaseWallMs: 0, plan: null, indexesUsed: [],
});

function setup() {
  const search = vi.fn<Prepared["search"]>().mockResolvedValue(keywordResponse([keywordHit("shared"), keywordHit("keyword")]));
  const vector = vi.fn<VectorSearchRepository["search"]>().mockResolvedValue([vectorHit("vector"), vectorHit("shared")]);
  const manifest: Prepared["manifest"] = {
    revision, financialRevision, documentId: scope.documentId, sourceSha256: "source-hash", outputHash: "committed",
    financialManifestHash: "financial-manifest", financialRevisionHash: "financial-hash", algorithm: chunkingConfig.algorithm,
    embedding: { ...model, provider: "ollama", contextLength: 2048,
      prefixes: { SEMANTIC_SIMILARITY: "clustering: ", RETRIEVAL_DOCUMENT: "search_document: ", RETRIEVAL_QUERY: "search_query: " } },
    tokenizerStrategy: "synthetic", targetTokenBudget: 500, similarityThreshold: 0.78,
    coverage: { chunks: 3, reviewChunks: 3, counts: { TABLE: 3, NARRATIVE: 0, CHART: 0, EMAIL: 0, PICTURE: 0 },
      sourceUnits: 1, financialRecords: 1, emailSegments: 0, chartExtractions: 0, missingVisualPages: [7] },
  };
  const assertEvidence = vi.fn<Prepared["assertEvidence"]>();
  const prepare = vi.fn<KeywordSearchService["prepare"]>().mockResolvedValue({
    manifest, assertEvidence, search, sourceUnit: () => undefined,
  });
  return { prepare, search, assertEvidence, vector, manifest, service: new HybridSearchService({ prepare }, { search: vector }) };
}

describe("hybrid search using mock channels", () => {
  it("applies topK and preserves the complete verified evidence for a shared hit", async () => {
    const { service, search, vector, assertEvidence, manifest } = setup();
    const result = await service.search(scope, "expenditure", { finalTopK: 1, vectorTopK: 4, keywordTopK: 5 });
    expect(search).toHaveBeenCalledWith("expenditure", { config: "simple", limit: 5 });
    expect(vector).toHaveBeenCalledExactlyOnceWith({ ...scope, revision }, "expenditure", 4, undefined, manifest.embedding);
    expect(assertEvidence).toHaveBeenCalledTimes(2);
    expect(result.diagnostics).toMatchObject({ vectorCandidateCount: 2, keywordCandidateCount: 2, keywordMatchCount: 2,
      mergedCandidateCount: 3, overlap: 1, bothChannelsContributed: true, finalResultCount: 1, reviewResultCount: 1,
      missingVisualPages: [7] });
    expect(result.results[0]).toMatchObject({
      chunkId: "shared", vectorRank: 2, keywordRank: 1, retrievalSource: "BOTH", financialRevision, revision,
      documentId: scope.documentId, contentSha256: "hash-shared", needsReview: true, verifiedCalculationInput: false,
      matchedFinancialSourceIds: ["unit"],
      financialEvidence: [{ rawValue: "(42)", currency: "GBP", scale: "1000000", measurementType: "MONETARY",
        scopeLabels: ["Departmental Group"], yearLabels: ["2023-24 (Restated)"], headerUnitIds: ["header"],
        contextUnitIds: ["context"], reviewReasons: ["Unconfirmed table continuation"], calculationStatus: "RESTRICTED",
        verifiedCalculationInput: false }],
    });
  });

  it("uses the activated supplemental edition for both channels and rejects prior edition hits", async () => {
    const { service, search, vector, manifest } = setup();
    const active = supplementalChunkRevision("f".repeat(64));
    manifest.revision = active;
    search.mockResolvedValue(keywordResponse([{ ...keywordHit("shared"), revision: active }]));
    vector.mockResolvedValueOnce([{ ...vectorHit("shared"), revision: active }]);
    const answer = await service.search(scope, "expenditure");
    expect(answer.chunkRevision).toBe(active);
    expect(vector.mock.calls[0]?.[0]).toEqual({ ...scope, revision: active });
    vector.mockResolvedValueOnce([vectorHit("shared")]);
    await expect(service.search(scope, "expenditure")).rejects.toThrow("out-of-scope or stale");
  });

  it("reuses document verification and starts both retrieval channels before either completes", async () => {
    const { service, prepare, search, vector } = setup();
    let finishVector!: (hits: VectorHit[]) => void;
    vector.mockImplementationOnce(() => new Promise(resolve => { finishVector = resolve; }));
    const prepared = await service.prepare(scope, { keywordConfiguration: "english" });
    const pending = prepared.search("audit opinion");
    expect(search).toHaveBeenCalledWith("audit opinion", { config: "english", limit: 40 });
    finishVector([]);
    await pending;
    await prepared.search("GDP growth");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(vector).toHaveBeenCalledTimes(2);
  });

  it("rejects unscoped or ineligible documents and invalid queries before either channel runs", async () => {
    const { service, prepare, search, vector } = setup();
    await expect(service.search(scope, "?!?")).rejects.toThrow("search query");
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Document validation blocks retrieval"));
    await expect(service.search({ ...scope, documentId: "unrelated" }, "audit")).rejects.toThrow("email scope");
    await expect(service.search(scope, "audit")).rejects.toThrow("validation blocks");
    expect(vector).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("rejects out-of-scope candidates, stale chunk and financial revisions, and conflicting metadata", async () => {
    const { service, vector, search } = setup();
    const candidate = vectorHit("shared");
    for (const hit of [{ ...candidate, documentId: "other" }, { ...candidate, revision: "stale" },
      { ...candidate, evidence: { financialRevision: "old-financial" } }]) {
      vector.mockResolvedValueOnce([hit]);
      await expect(service.search(scope, "audit")).rejects.toThrow("out-of-scope or stale");
    }
    search.mockResolvedValueOnce(keywordResponse([{ ...keywordHit("shared"), pageNumbers: [144] }]));
    await expect(service.search(scope, "audit")).rejects.toThrow("Conflicting evidence");
  });

  it("reports both failed channels and disallows partial results", async () => {
    const { service, vector, search } = setup();
    vector.mockRejectedValueOnce(new Error("local model unavailable"));
    await expect(service.search(scope, "audit")).rejects.toMatchObject({ failedChannels: ["VECTOR"] });
    search.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(service.search(scope, "audit")).rejects.toMatchObject({ failedChannels: ["KEYWORD"] });
    vector.mockRejectedValueOnce(new Error("local model unavailable"));
    search.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(service.search(scope, "audit")).rejects.toMatchObject({ failedChannels: ["VECTOR", "KEYWORD"] });
  });

  it("reports a lexical miss separately from a failed channel and leaves vector candidates unverified", async () => {
    const { service, search } = setup();
    search.mockResolvedValue(keywordResponse([]));
    const result = await service.search(scope, "Treasury lunar base spending");
    expect(result.status).toBe("COMPLETE");
    expect(result.diagnostics).toMatchObject({ keywordMatchCount: 0, vectorCandidateCount: 2, bothChannelsContributed: false,
      overlap: 0, finalResultCount: 2 });
    expect(result.results.every(hit => hit.retrievalSource === "VECTOR" && !hit.verifiedCalculationInput)).toBe(true);
  });
});

it("rejects a mismatched Ollama identity before generating a query vector", async () => {
  const embed = vi.fn();
  const embeddings = {
    embed, identity: vi.fn().mockResolvedValue({ ...model, digest: "b".repeat(64) }),
  } as unknown as EmbeddingService;
  await expect(new VectorSearchRepository(embeddings).search(scope, "audit", 5, undefined, model)).rejects.toThrow("verified chunk revision");
  expect(embed).not.toHaveBeenCalled();
});
