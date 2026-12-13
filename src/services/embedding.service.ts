import { createHash } from "node:crypto";
import { OllamaClient } from "./ollama-client";

export const embeddingPrefixes = {
  SEMANTIC_SIMILARITY: "clustering: ",
  RETRIEVAL_DOCUMENT: "search_document: ",
  RETRIEVAL_QUERY: "search_query: ",
} as const;
export type EmbeddingTask = keyof typeof embeddingPrefixes;
export const tokenizerStrategy = "estimate-v1: UTF-8 letter runs divided by 3, digits and punctuation counted separately";

export function estimateTokens(text: string) {
  let count = 0;
  for (const match of text.matchAll(/[\p{L}\p{M}]+|\S/gu)) count += Math.ceil(Buffer.byteLength(match[0], "utf8") / 3);
  return count;
}

export function embeddingInput(text: string, task: EmbeddingTask) {
  const prefix = embeddingPrefixes[task];
  let content = text.trim();
  while (content.startsWith(prefix)) content = content.slice(prefix.length).trimStart();
  if (!content || Object.values(embeddingPrefixes).some(other => content.startsWith(other))) {
    throw new Error("Embedding input is empty or carries a conflicting task prefix");
  }
  return prefix + content;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const embeddingCacheKey = (identity: string, task: EmbeddingTask, input: string) =>
  hash(JSON.stringify([identity, embeddingPrefixes[task], hash(input)]));

export class EmbeddingService {
  private readonly cache = new Map<string, number[]>();
  private modelPromise?: ReturnType<OllamaClient["model"]>;

  constructor(readonly client = new OllamaClient()) {}

  async identity(signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.modelPromise ??= this.client.model(this.client.config.embeddingModel, "embedding", signal).catch(error => {
      this.modelPromise = undefined;
      throw error;
    });
    const model = await this.modelPromise;
    signal?.throwIfAborted();
    const contextLength = Math.min(model.contextLength ?? 2048, 2048);
    return { model: model.name, digest: model.digest, contextLength, dimensions: this.client.config.dimensions,
      storageIdentity: model.name + "@sha256:" + model.digest };
  }

  async countTokens(text: string): Promise<number> { return estimateTokens(text); }

  async embed(text: string, task: EmbeddingTask = "SEMANTIC_SIMILARITY", signal?: AbortSignal) {
    return (await this.embedBatch([text], task, signal))[0]!;
  }

  async embedBatch(texts: string[], task: EmbeddingTask = "SEMANTIC_SIMILARITY", signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    const input = texts.map(text => embeddingInput(text, task));
    const identity = await this.identity(signal);
    if (input.some(text => Buffer.byteLength(text, "utf8") + 8 > identity.contextLength)) {
      throw new Error("Embedding input exceeds the conservative local context limit");
    }
    const cacheIdentity = JSON.stringify([identity.storageIdentity, identity.dimensions, identity.contextLength, "l2-v1"]);
    const keys = input.map(text => embeddingCacheKey(cacheIdentity, task, text));
    const resolved = new Map<string, number[]>();
    const pending = new Map<string, string>();
    keys.forEach((key, index) => {
      const cached = this.cache.get(key);
      if (cached) resolved.set(key, cached);
      else pending.set(key, input[index]!);
    });
    const entries = [...pending];
    for (let start = 0; start < entries.length; start += this.client.config.batchSize) {
      const batch = entries.slice(start, start + this.client.config.batchSize);
      const result = await this.client.embed(batch.map(([, text]) => text), identity.contextLength, signal);
      if (result.length !== batch.length) throw new Error("Ollama embedding batch response count mismatch");
      const vectors = result.map(vector => {
        if (vector.length !== identity.dimensions || vector.some(value => !Number.isFinite(value))) {
          throw new Error("Invalid Ollama embedding dimensions or values");
        }
        const length = Math.hypot(...vector);
        if (!Number.isFinite(length) || length <= 0) throw new Error("Invalid Ollama embedding norm");
        return vector.map(value => value / length);
      });
      batch.forEach(([key], index) => {
        const vector = vectors[index]!;
        resolved.set(key, vector);
        this.cache.set(key, vector);
        if (this.cache.size > 2048) this.cache.delete(this.cache.keys().next().value!);
      });
    }
    return keys.map(key => [...resolved.get(key)!]);
  }

  cosineSimilarity(first: number[], second: number[]) {
    if (first.length !== this.client.config.dimensions || second.length !== first.length) {
      throw new Error("Invalid vector dimensions");
    }
    const similarity = first.reduce((sum, value, index) => sum + value * second[index]!, 0) /
      (Math.hypot(...first) * Math.hypot(...second));
    if (!Number.isFinite(similarity)) throw new Error("Invalid embedding cosine similarity");
    return Math.max(-1, Math.min(1, similarity));
  }
}
