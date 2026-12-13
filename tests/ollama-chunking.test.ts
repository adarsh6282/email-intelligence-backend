import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ transaction: vi.fn(), findMany: vi.fn(), createMany: vi.fn(), queryRaw: vi.fn() }));
vi.mock("../src/config/database", () => ({ prisma: {
  $transaction: db.transaction, chunk: { findMany: db.findMany }, $queryRaw: db.queryRaw,
} }));

import { ollamaConfig, readOllamaConfig } from "../src/config/ollama";
import { chunkingConfig } from "../src/config/chunking";
import { OllamaClient } from "../src/services/ollama-client";
import { EmbeddingService, embeddingCacheKey, embeddingInput, estimateTokens } from "../src/services/embedding.service";
import { OllamaAnswerService, calculateApprovedAmounts, verifyStructuredAnswer } from "../src/services/ollama-answer.service";
import { chunkKey, startsNewNarrative } from "../src/utils/chunk-integrity";
import { sha256 } from "../src/utils/financial-v6-evidence";
import { ChunkRepository } from "../src/repositories/chunk.repository";
import { VectorSearchRepository } from "../src/repositories/vector-search.repository";

const digest = "a".repeat(64);
const vec = (index: number) => Array.from({ length: 768 }, (_, i) => i === index ? 1 : 0);
const evidence = [{ chunkId: "chunk", sourceUnitIds: ["source"], pages: [1], text: "Estimated cost GBP 10.00.", needsReview: true }];
const supported = JSON.stringify({ status: "ANSWERED", claims: [{
  quote: evidence[0]!.text, chunkId: "chunk", sourceUnitIds: ["source"], pages: [1],
}] });
function fakeClient(options: { vectors?: number[][]; missing?: boolean; remote?: boolean; chat?: string; batchSize?: number } = {}) {
  const handler = vi.fn(async (url: string, init?: RequestInit) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/api/tags") return Response.json({ models: options.missing ? [] : [
      { name: ollamaConfig.embeddingModel, digest }, { name: ollamaConfig.answerModel, digest },
    ] });
    if (pathname === "/api/show") return Response.json({
      capabilities: ["embedding", "completion"], model_info: { "nomic.context_length": 2048 },
      ...(options.remote ? { remote_host: "external" } : {}),
    });
    if (pathname === "/api/embed") {
      const { input } = JSON.parse(String(init?.body));
      return Response.json({ embeddings: options.vectors ?? input.map((_: unknown, i: number) => vec(i)),
        prompt_eval_count: 15, total_duration: 1e6 });
    }
    if (pathname === "/api/chat") return Response.json({ message: { content: options.chat ?? '{"excerptIds":[1]}' }, done: true, eval_count: 4 });
    throw new Error("Unexpected request " + pathname);
  });
  return { client: new OllamaClient({ ...ollamaConfig, batchSize: options.batchSize ?? 16 }, handler as typeof fetch), handler };
}

describe("local Ollama transport", () => {
  it("rejects external endpoints, cloud tags, and remote model metadata", async () => {
    expect(() => readOllamaConfig({ OLLAMA_BASE_URL: "http://127.0.0.1.attacker.test" })).toThrow("loopback");
    expect(() => readOllamaConfig({ OLLAMA_ANSWER_MODEL: "qwen3:4b-cloud" })).toThrow("installed");
    expect(readOllamaConfig({ OLLAMA_BASE_URL: "http://localhost:11434" }).baseUrl).toBe("http://127.0.0.1:11434");
    await expect(fakeClient({ remote: true }).client.model(ollamaConfig.embeddingModel, "embedding")).rejects.toThrow("local embedding");
  });

  it("fails on a missing model and never follows redirects", async () => {
    await expect(new EmbeddingService(fakeClient({ missing: true }).client).identity()).rejects.toThrow("missing");
    const redirect = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://example.test" } }));
    await expect(new OllamaClient(ollamaConfig, redirect as typeof fetch).tags()).rejects.toThrow("302");
    expect(redirect).toHaveBeenCalledWith(expect.stringContaining("127.0.0.1"), expect.objectContaining({ redirect: "manual" }));
    expect(redirect).toHaveBeenCalledTimes(1);
  });

  it("bounds retries and reports an unavailable daemon", async () => {
    const unreachable = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const client = new OllamaClient(ollamaConfig, unreachable as typeof fetch);
    await expect(client.tags()).rejects.toThrow("failed or timed out");
    expect(client.stats).toMatchObject({ requests: 2, retries: 1, errors: 2 });
  });

  it("enforces timeouts and respects caller cancellation", async () => {
    const handler = vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      const signal = init?.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const client = new OllamaClient({ ...ollamaConfig, timeoutMs: 20 }, handler as typeof fetch);
    await expect(client.tags()).rejects.toThrow("timed out");
    const controller = new AbortController();
    const request = client.tags(controller.signal);
    controller.abort();
    await expect(request).rejects.toHaveProperty("name", "AbortError");
    expect(client.stats.retries).toBe(1);
  });
});

describe("Nomic embedding identity and shape", () => {
  it("uses task prefixes once and keeps cache and batch results in input order", async () => {
    expect(embeddingInput("search_document: search_document: tax", "RETRIEVAL_DOCUMENT")).toBe("search_document: tax");
    expect(embeddingInput("tax", "RETRIEVAL_QUERY")).toBe("search_query: tax");
    expect(embeddingInput("tax", "SEMANTIC_SIMILARITY")).toBe("clustering: tax");
    expect(() => embeddingInput("search_query: tax", "SEMANTIC_SIMILARITY")).toThrow("conflicting");
    expect(embeddingCacheKey(digest, "RETRIEVAL_QUERY", "x")).not.toEqual(embeddingCacheKey("b".repeat(64), "RETRIEVAL_QUERY", "x"));
    const { client, handler } = fakeClient();
    const service = new EmbeddingService(client);
    expect(await service.embedBatch(["one", "two", "one"], "RETRIEVAL_DOCUMENT")).toEqual([vec(0), vec(1), vec(0)]);
    expect(await service.embed("two", "RETRIEVAL_DOCUMENT")).toEqual(vec(1));
    const [, request] = handler.mock.calls.find(([url]) => url.endsWith("/api/embed"))!;
    expect(JSON.parse(String(request?.body))).toMatchObject({ input: ["search_document: one", "search_document: two"], truncate: false });
    expect(handler.mock.calls.filter(([url]) => url.endsWith("/api/embed"))).toHaveLength(1);
    expect(client.stats.promptTokens).toBe(15);
  });

  it("rejects malformed, zero-norm and mismatched embedding batches", async () => {
    for (const [vectors, message] of [[[[]], "dimensions"], [[Array(768).fill(0)], "norm"], [[], "response count"]] as const) {
      await expect(new EmbeddingService(fakeClient({ vectors: vectors.map(vector => [...vector]) }).client)
        .embed("one")).rejects.toThrow(message);
    }
  });

  it("rejects oversized input before inference and bounds configured batches", async () => {
    const { client, handler } = fakeClient({ batchSize: 1 });
    const service = new EmbeddingService(client);
    await expect(service.embed("x".repeat(2048))).rejects.toThrow("context limit");
    expect(handler.mock.calls.filter(([url]) => url.endsWith("/api/embed"))).toHaveLength(0);
    await service.embedBatch(["one", "two"]);
    expect(handler.mock.calls.filter(([url]) => url.endsWith("/api/embed"))).toHaveLength(2);
  });

  it("applies a tested similarity and combined estimated token limit", () => {
    expect(startsNewNarrative(0.9, 499)).toBe(false);
    expect(startsNewNarrative(0.63, 499)).toBe(true);
    expect(startsNewNarrative(0.9, 501)).toBe(true);
  });

  it("keeps future vector lookup restricted to the local query model identity and chunk evidence", async () => {
    db.queryRaw.mockResolvedValue([]);
    const { client, handler } = fakeClient();
    const scope = { documentId: "9bfd370b-dfcd-4c27-afe9-42572d5dbb31", emailId: "37af6317-77bb-43f2-a6ce-74a52fb4bad5" };
    await new VectorSearchRepository(new EmbeddingService(client)).search(scope, "revenue");
    const [{ sql, values }] = db.queryRaw.mock.calls[0]!;
    expect(sql).toContain("e.\"taskType\" = 'RETRIEVAL_DOCUMENT'");
    expect(sql).toContain('e."contentSha256" = c."contentSha256"');
    expect(values).toContain(scope.emailId);
    expect(values).toContain(scope.documentId);
    expect(values).toContain(ollamaConfig.embeddingModel + "@sha256:" + digest);
    expect(values).toContain(chunkingConfig.revision);
    expect(String(handler.mock.calls.find(([url]) => url.endsWith("/api/embed"))?.[1]?.body)).toContain("search_query: revenue");
  });
});

describe("structured local answers", () => {
  it("validates exact quotes, complete citations, and server-owned uncertainty", async () => {
    const { client, handler } = fakeClient();
    const answer = await new OllamaAnswerService(client).answer("What is the estimated cost?", evidence);
    expect(answer.claims[0]).toMatchObject({ chunkId: "chunk", pages: [1], needsReview: true });
    const request = handler.mock.calls.find(([url]) => url.endsWith("/api/chat"))?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({ stream: false, think: false, options: { temperature: 0, num_ctx: 8192 } });
  });

  it("rejects invalid JSON, invented citations and unsupported claims", async () => {
    const question = "What is the estimated cost?";
    await expect(new OllamaAnswerService(fakeClient({ chat: "not json" }).client).answer(question, evidence)).rejects.toThrow();
    await expect(new OllamaAnswerService(fakeClient({ chat: '{"excerptIds":[99]}' }).client)
      .answer(question, evidence)).rejects.toThrow("unavailable evidence excerpt");
    expect(() => verifyStructuredAnswer(supported.replace('"pages":[1]', '"pages":[2]'), evidence)).toThrow("unsupported");
    expect(() => verifyStructuredAnswer(supported.replace("10.00", "20.00"), evidence)).toThrow("unsupported");
    expect(verifyStructuredAnswer('{"status":"INSUFFICIENT_EVIDENCE","claims":[]}', evidence).claims).toEqual([]);
  });

  it("abstains when no excerpt contains the requested fact's anchors", async () => {
    const { client, handler } = fakeClient();
    await expect(new OllamaAnswerService(client).answer("Who approved the estimated cost?", evidence))
      .resolves.toEqual({ status: "INSUFFICIENT_EVIDENCE", claims: [] });
    expect(handler).not.toHaveBeenCalled();
  });

  it("calculates with Decimal only for approved same-currency operands", () => {
    const operands = ["0.1", "0.2"].map(value => ({ value, currency: "GBP", needsReview: false, verifiedCalculationInput: true }));
    expect(calculateApprovedAmounts("add", operands)).toEqual({ currency: "GBP", value: "0.3" });
    expect(() => calculateApprovedAmounts("add", [{ ...operands[0]!, needsReview: true }, operands[1]!])).toThrow("approved");
  });
});

describe("transactional Ollama chunk persistence", () => {
  const content = "Revenue";
  const record = { documentId: "doc", revision: chunkingConfig.revision, ordinal: 1, type: "NARRATIVE" as const,
    content, contentSha256: sha256(content), tokenCount: estimateTokens(content), pageNumbers: [1],
    sourceUnitIds: ["source"], threadSegmentId: null, visualExtractionId: null, evidenceJson: "{}", needsReview: false };
  const chunk = { ...record, chunkKey: chunkKey(record) };
  const row = { ...chunk, id: "persisted", createdAt: new Date(0) };
  beforeEach(() => vi.resetAllMocks());

  it("verifies committed content and skips all writes on an identical replay", async () => {
    db.transaction.mockImplementation(callback => callback({ chunk: { findMany: db.findMany, createMany: db.createMany } }));
    db.findMany.mockResolvedValueOnce([]).mockResolvedValue([row]);
    db.createMany.mockResolvedValue({ count: 1 });
    const repository = new ChunkRepository();
    expect(await repository.saveChunks("doc", [chunk])).toEqual({ inserted: 1, totalChunks: 1 });
    expect(await repository.saveChunks("doc", [chunk])).toEqual({ inserted: 0, totalChunks: 1 });
    expect(db.createMany).toHaveBeenCalledTimes(1);
    await expect(repository.saveChunks("doc", [{ ...chunk, chunkKey: "forged" }])).rejects.toThrow("deterministic key");
  });
});
