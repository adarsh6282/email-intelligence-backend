import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import { EmbeddingService } from "../services/embedding.service";

export class VectorSearchRepository {
  constructor(private readonly embeddings = new EmbeddingService()) {}

  async search(documentId: string, query: string, limit = 5, signal?: AbortSignal) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid search limit");
    const identity = await this.embeddings.identity(signal);
    const vector = JSON.stringify(await this.embeddings.embed(query, "RETRIEVAL_QUERY", signal));
    signal?.throwIfAborted();
    return prisma.$queryRaw<{ chunkId: string; content: string; evidenceJson: string; similarity: number }[]>`
      SELECT c.id AS "chunkId", c.content, c."evidenceJson", 1 - (e.embedding <=> ${vector}::vector) AS similarity
      FROM "ChunkEmbedding" e JOIN "Chunk" c ON c.id = e."chunkId"
      WHERE c."documentId" = ${documentId}::uuid AND c.revision = ${chunkingConfig.revision}
        AND e.model = ${identity.storageIdentity} AND e.dimensions = ${identity.dimensions}::int
        AND e."taskType" = 'RETRIEVAL_DOCUMENT' AND e."contentSha256" = c."contentSha256"
        AND c."evidenceJson"::jsonb ->> 'modelDigest' = ${identity.digest}
        AND c."evidenceJson"::jsonb ->> 'model' = ${identity.model}
      ORDER BY e.embedding <=> ${vector}::vector LIMIT ${limit}::int
    `;
  }
}
