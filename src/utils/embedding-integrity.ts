import { createHash } from "node:crypto";
import { chunkingConfig } from "../config/chunking";

export const documentEmbeddingTask = "RETRIEVAL_DOCUMENT";
export const vectorEncoding = "pgvector-wire-float32-be-v1";
export const storageModel = (model: string, digest: string) => model + "@sha256:" + digest;

export function encodeVector(input: readonly number[]) {
  if (input.length !== chunkingConfig.dimensions || input.some(value => !Number.isFinite(value))) {
    throw new Error("Invalid embedding dimensions or values");
  }
  const vector = input.map(value => Math.fround(value) || 0);
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("Invalid Float32 embedding norm");
  const wire = Buffer.alloc(4 + vector.length * 4);
  wire.writeUInt16BE(vector.length);
  vector.forEach((value, index) => wire.writeFloatBE(value, 4 + index * 4));
  return { text: JSON.stringify(vector), hash: createHash("sha256").update(wire).digest("hex") };
}

export interface EmbeddingRow {
  chunkId: string;
  model: string;
  dimensions: number;
  taskType: string;
  contentSha256: string;
  vectorSha256: string;
  actualVectorHash: string;
  norm: number;
}

export function auditEmbeddingRows(chunks: readonly { id: string; contentSha256: string }[],
  rows: EmbeddingRow[], model: string) {
  const expected = new Map(chunks.map(chunk => [chunk.id, chunk.contentSha256]));
  if (expected.size !== chunks.length) throw new Error("Duplicate eligible chunk IDs");
  const seen = new Set<string>(), verified = new Map<string, string>();
  const errors = { invalidVectors: 0, incorrectModelIdentities: 0, contentHashMismatches: 0,
    vectorHashMismatches: 0, duplicates: 0 };
  for (const row of rows) {
    if (!expected.has(row.chunkId)) throw new Error("Unexpected embedding chunk ID");
    if (row.model !== model || row.taskType !== documentEmbeddingTask) {
      errors.incorrectModelIdentities++;
      continue;
    }
    if (seen.has(row.chunkId)) {
      errors.duplicates++;
      continue;
    }
    seen.add(row.chunkId);
    const shapeOk = row.dimensions === chunkingConfig.dimensions && Number.isFinite(row.norm) && row.norm > 0;
    const contentOk = row.contentSha256 === expected.get(row.chunkId);
    const vectorOk = /^[0-9a-f]{64}$/.test(row.vectorSha256) && row.actualVectorHash === row.vectorSha256;
    if (!shapeOk) errors.invalidVectors++;
    if (!contentOk) errors.contentHashMismatches++;
    if (!vectorOk) errors.vectorHashMismatches++;
    if (shapeOk && contentOk && vectorOk) verified.set(row.chunkId, row.vectorSha256);
  }
  const missing = chunks.filter(chunk => !seen.has(chunk.id)).map(chunk => chunk.id);
  return { verified, missing, errors, complete: verified.size === expected.size &&
    Object.values(errors).every(count => count === 0) };
}
