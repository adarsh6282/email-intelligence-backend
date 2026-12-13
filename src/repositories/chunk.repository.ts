import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import type { ChunkInput } from "../types/chunking.types";
import { validateChunkIdentity } from "../utils/chunk-integrity";
import { canonical } from "../utils/financial-v6-evidence";

function payload({ id: _id, createdAt: _time, ...chunk }: ChunkInput & { id: string; createdAt: Date }): ChunkInput {
  return chunk;
}

export function verifyChunkPayloads(expected: ChunkInput[], actual: ChunkInput[]) {
  const stored = [...actual].sort((a, b) => a.ordinal - b.ordinal);
  if (canonical(expected) !== canonical(stored)) throw new Error("Stored Ollama chunks differ from the expected revision");
}

export class ChunkRepository {
  readCommittedRows(documentId: string) {
    return prisma.chunk.findMany({
      where: { documentId, revision: chunkingConfig.revision }, orderBy: { ordinal: "asc" },
    });
  }

  async readCommitted(documentId: string) {
    const rows = await this.readCommittedRows(documentId);
    return rows.map(payload);
  }

  async saveChunks(documentId: string, chunks: ChunkInput[]) {
    if (!chunks.length || new Set(chunks.map(chunk => chunk.chunkKey)).size !== chunks.length) {
      throw new Error("Expected a nonempty chunk set with unique keys");
    }
    chunks.forEach((chunk, index) => {
      validateChunkIdentity(chunk, documentId);
      if (chunk.ordinal !== index + 1) throw new Error("Chunk ordinal coverage is incomplete");
    });
    const inserted = await prisma.$transaction(async tx => {
      const where = { documentId, revision: chunkingConfig.revision };
      const existing = await tx.chunk.findMany({ where });
      if (existing.length) {
        verifyChunkPayloads(chunks, existing.map(payload));
        return 0;
      }
      let count = 0;
      for (let offset = 0; offset < chunks.length; offset += 100) {
        const result = await tx.chunk.createMany({ data: chunks.slice(offset, offset + 100), skipDuplicates: true });
        count += result.count;
      }
      verifyChunkPayloads(chunks, (await tx.chunk.findMany({ where })).map(payload));
      return count;
    }, { timeout: 120_000 });
    const committed = await this.readCommitted(documentId);
    verifyChunkPayloads(chunks, committed);
    return { inserted, totalChunks: committed.length };
  }
}
