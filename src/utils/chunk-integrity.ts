import { chunkingConfig } from "../config/chunking";
import type { ChunkInput } from "../types/chunking.types";
import { canonical, sha256 } from "./financial-v6-evidence";
import { estimateTokens } from "../services/embedding.service";

export function chunkKey(record: Omit<ChunkInput, "chunkKey">) {
  return sha256(canonical(record));
}

export function validateChunkIdentity(chunk: ChunkInput, documentId: string, revision: string = chunkingConfig.revision) {
  const { chunkKey: key, ...record } = chunk;
  if (chunk.documentId !== documentId || chunk.revision !== revision ||
      !chunk.content.trim() || chunk.contentSha256 !== sha256(chunk.content) ||
      chunk.tokenCount !== estimateTokens(chunk.content) || chunk.tokenCount > chunkingConfig.maxTokens ||
      key !== chunkKey(record)) throw new Error("Invalid Ollama chunk content, token estimate, or deterministic key");
}

export function startsNewNarrative(similarity: number, combinedTokens: number) {
  return similarity < chunkingConfig.similarityThreshold || combinedTokens > chunkingConfig.maxTokens;
}
