import { beforeEach, describe, expect, it, vi } from "vitest";
const database = vi.hoisted(() => ({ transaction: vi.fn(), readCommitted: vi.fn() }));
vi.mock("../src/config/database", () => ({ prisma: {
  $transaction: database.transaction, $queryRaw: database.readCommitted,
} }));

import { EmbeddingRepository } from "../src/repositories/embedding.repository";
import { compareNeighbors, presentSearchRow, VectorSearchRepository } from "../src/repositories/vector-search.repository";
import { OllamaClient } from "../src/services/ollama-client";
import { EmbeddingService } from "../src/services/embedding.service";
import { assertDigest } from "../src/services/embedding-indexing.service";
import { auditEmbeddingRows, documentEmbeddingTask, encodeVector, storageModel, type EmbeddingRow } from "../src/utils/embedding-integrity";

const digest = "a".repeat(64);
const model = storageModel("nomic-embed-text:v1.5", digest);
const chunk = { id: "chunk", chunkKey: "key", contentSha256: "content-hash", content: "content" };
const vector = encodeVector([0.1, -0, ...Array(766).fill(0)]);
const row: EmbeddingRow = { chunkId: chunk.id, taskType: documentEmbeddingTask, model, dimensions: 768,
  contentSha256: chunk.contentSha256, vectorSha256: vector.hash, actualVectorHash: vector.hash, norm: 0.1 };
const scope = { emailId: "37af6317-77bb-43f2-a6ce-74a52fb4bad5", documentId: "a0c3aa9d-b62a-4733-b431-79c3f9cf52e7" };

beforeEach(() => vi.resetAllMocks());

describe("embedding audit", () => {
  it("hashes stable Float32 values and rejects invalid vectors", () => {
    expect(JSON.parse(vector.text).slice(0, 2)).toEqual([Math.fround(0.1), 0]);
    expect(encodeVector(JSON.parse(vector.text))).toEqual(vector);
    expect(() => encodeVector([1])).toThrow("dimensions");
    expect(() => encodeVector(Array(768).fill(0))).toThrow("norm");
    expect(() => encodeVector(Array(768).fill(Number.MAX_VALUE))).toThrow("norm");
  });

  it("identifies exactly which chunks remain after an interrupted run", () => {
    const audit = auditEmbeddingRows([chunk, { ...chunk, id: "missing" }], [row], model);
    expect(audit.complete).toBe(false);
    expect(audit.missing).toEqual(["missing"]);
    expect([...audit.verified.keys()]).toEqual([chunk.id]);
  });

  it("detects incompatible, stale, corrupt, duplicate and wrong-dimension rows", () => {
    expect(auditEmbeddingRows([chunk], [{ ...row, model: "legacy" }], model).errors.incorrectModelIdentities).toBe(1);
    expect(auditEmbeddingRows([chunk], [{ ...row, contentSha256: "stale" }], model).errors.contentHashMismatches).toBe(1);
    expect(auditEmbeddingRows([chunk], [{ ...row, actualVectorHash: "broken" }], model).errors.vectorHashMismatches).toBe(1);
    expect(auditEmbeddingRows([chunk], [{ ...row, dimensions: 12 }], model).errors.invalidVectors).toBe(1);
    expect(auditEmbeddingRows([chunk], [row, row], model).errors.duplicates).toBe(1);
    expect(auditEmbeddingRows([chunk], [row], model).complete).toBe(true);
  });

  it("stops on a model digest change", async () => {
    const client = new OllamaClient();
    vi.spyOn(client, "tags").mockResolvedValue({ models: [{ name: "nomic-embed-text:v1.5", digest: "b".repeat(64) }] });
    await expect(assertDigest(client, "nomic-embed-text:v1.5", digest)).rejects.toThrow("digest changed");
  });
});

describe("transactional batch persistence", () => {
  const data = [{ chunk, vector }];
  function transaction(primary = [chunk], count = 1) {
    const tx = { $queryRaw: vi.fn().mockResolvedValueOnce(primary).mockResolvedValue([row]),
      $executeRaw: vi.fn().mockResolvedValue(count) };
    database.transaction.mockImplementation(callback => callback(tx));
    database.readCommitted.mockResolvedValue([row]);
    return tx;
  }
  it("checks staged and committed vectors and treats duplicate insertions idempotently", async () => {
    transaction();
    expect(await new EmbeddingRepository().persistBatch(scope, model, data)).toBe(1);
    expect(database.readCommitted).toHaveBeenCalledTimes(1);
    transaction([chunk], 0);
    expect(await new EmbeddingRepository().persistBatch(scope, model, data)).toBe(0);
    transaction([chunk], 0);
    database.readCommitted.mockResolvedValue([{ ...row, actualVectorHash: "damaged" }]);
    await expect(new EmbeddingRepository().persistBatch(scope, model, data)).rejects.toThrow("read-back");
  });
  it("stops on stale primary content or a failed transaction without reading back", async () => {
    const tx = transaction([{ ...chunk, contentSha256: "stale" }]);
    await expect(new EmbeddingRepository().persistBatch(scope, model, data)).rejects.toThrow("changed");
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    tx.$queryRaw.mockReset().mockResolvedValue([chunk]);
    tx.$executeRaw.mockRejectedValue(new Error("write failure"));
    await expect(new EmbeddingRepository().persistBatch(scope, model, data)).rejects.toThrow("write failure");
    expect(database.readCommitted).not.toHaveBeenCalled();
  });
});

describe("retrieval diagnostics", () => {
  const hit = { chunkId: "one", content: "Revenue", type: "TABLE" as const, similarity: 0.9, pageNumbers: [3],
    sourceUnitIds: ["source"], threadSegmentId: null, visualExtractionId: null, needsReview: true,
    evidenceJson: JSON.stringify({ financialCells: [{ measurementType: "MONETARY", currency: "GBP", scale: "1000",
      columnHeaders: ["2023–24 restated"], rowHeaders: ["Departmental Group"], reviewReasons: ["ambiguous"],
      verifiedCalculationInput: true }] }) };

  it("preserves uncertainty and financial scope while withholding calculation approval", () => {
    expect(presentSearchRow(hit)).toMatchObject({ needsReview: true, pageNumbers: [3], sourceUnitIds: ["source"],
      financialEvidence: [{ currency: "GBP", rowHeaders: ["Departmental Group"], yearLabels: ["2023–24 restated"],
        reviewReasons: ["ambiguous"], verifiedCalculationInput: false }] });
  });

  it("compares the same query with exact and observed HNSW plans", async () => {
    const service = new EmbeddingService();
    vi.spyOn(service, "identity").mockResolvedValue({ model: "nomic-embed-text:v1.5", digest, dimensions: 768,
      contextLength: 2048, storageIdentity: model });
    vi.spyOn(service, "embed").mockResolvedValue([1, ...Array(767).fill(0)]);
    vi.spyOn(service.client, "tags").mockResolvedValue({ models: [{ name: "nomic-embed-text:v1.5", digest }] });
    const a = [{ "QUERY PLAN": [{ Plan: { "Node Type": "Seq Scan" }, "Execution Time": 20 }] }];
    const b = [{ "QUERY PLAN": [{ Plan: { "Node Type": "Index Scan",
      "Index Name": "ChunkEmbedding_embedding_hnsw_idx" }, "Execution Time": 2 }] }];
    const tx = { $executeRaw: vi.fn(), $queryRaw: vi.fn()
      .mockResolvedValueOnce(a).mockResolvedValueOnce([hit]).mockResolvedValueOnce(b).mockResolvedValueOnce([hit]) };
    database.transaction.mockImplementation(callback => callback(tx));
    const result = await new VectorSearchRepository(service).compare(scope, "Revenue", 5);
    expect(result).toMatchObject({ hnswUsed: true, recallAtK: 1, overlap: 1 });
    expect(tx.$queryRaw.mock.calls[1]?.[0]).toBe(tx.$queryRaw.mock.calls[3]?.[0]);
    expect(compareNeighbors([hit, { chunkId: "two" }], [hit])).toMatchObject({ overlap: 1, recallAtK: 0.5 });
  });
});
