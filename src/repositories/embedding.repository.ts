import { randomUUID } from "node:crypto";
import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { chunkingConfig } from "../config/chunking";
import { auditEmbeddingRows, documentEmbeddingTask, type EmbeddingRow } from "../utils/embedding-integrity";

export interface EmbeddingScope { emailId: string; documentId: string; revision?: string }
export interface IndexableChunk { id: string; chunkKey: string; content: string; contentSha256: string }
type ReadDb = Pick<Prisma.TransactionClient, "$queryRaw">;

export class EmbeddingRepository {
  async inspectSchema() {
    const [column] = await prisma.$queryRaw<{ type: string; version: string }[]>`
      SELECT format_type(a.atttypid, a.atttypmod) AS type, x.extversion AS version
      FROM pg_attribute a CROSS JOIN pg_extension x
      WHERE a.attrelid = to_regclass('"ChunkEmbedding"') AND a.attname = 'embedding'
        AND NOT a.attisdropped AND x.extname = 'vector'
    `;
    const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string; valid: boolean }[]>`
      SELECT i.indexname, i.indexdef, p.indisvalid AS valid FROM pg_indexes i
      JOIN pg_class c ON c.relname = i.indexname AND c.relnamespace = current_schema()::regnamespace
      JOIN pg_index p ON p.indexrelid = c.oid
      WHERE i.schemaname = current_schema() AND i.tablename = 'ChunkEmbedding'
    `;
    const hnsw = indexes.find(index => index.valid && /USING hnsw \(embedding vector_cosine_ops\)/.test(index.indexdef));
    const unique = indexes.find(index => index.valid && /CREATE UNIQUE INDEX.*\("chunkId", model, "taskType"\)$/.test(index.indexdef));
    if (column?.type !== "vector(768)" || !hnsw || !unique) throw new Error("Incompatible pgvector column or indexes");
    return { ...column, hnsw: hnsw.indexname, unique: unique.indexname };
  }

  async listChunks(scope: EmbeddingScope) {
    return prisma.chunk.findMany({
      where: { documentId: scope.documentId, revision: scope.revision ?? chunkingConfig.revision,
        document: { attachment: { emailId: scope.emailId } } },
      orderBy: { ordinal: "asc" }, select: { id: true, chunkKey: true, content: true, contentSha256: true },
    });
  }

  readRows(scope: EmbeddingScope, db: ReadDb = prisma, ids?: string[]) {
    return db.$queryRaw<EmbeddingRow[]>(Prisma.sql`
      SELECT e."chunkId", e.model, e.dimensions, e."taskType", e."contentSha256",
        e."vectorSha256", encode(sha256(vector_send(e.embedding)), 'hex') AS "actualVectorHash",
        vector_norm(e.embedding) AS norm
      FROM "ChunkEmbedding" e JOIN "Chunk" c ON c.id = e."chunkId"
      JOIN "Document" d ON d.id = c."documentId" JOIN "Attachment" a ON a.id = d."attachmentId"
      WHERE a."emailId" = ${scope.emailId}::uuid AND d.id = ${scope.documentId}::uuid
        AND c.revision = ${scope.revision ?? chunkingConfig.revision}
        ${ids ? Prisma.sql`AND c.id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})` : Prisma.empty}
    `);
  }

  async persistBatch(scope: EmbeddingScope, model: string,
    batch: { chunk: IndexableChunk; vector: { text: string; hash: string } }[]) {
    if (!batch.length) return 0;
    const expected = batch.map(entry => entry.chunk);
    const ids = expected.map(chunk => chunk.id);
    const inserted = await prisma.$transaction(async tx => {
      const primary = await tx.$queryRaw<{ id: string; chunkKey: string; contentSha256: string }[]>`
        SELECT c.id, c."chunkKey", c."contentSha256" FROM "Chunk" c
        JOIN "Document" d ON d.id = c."documentId" JOIN "Attachment" a ON a.id = d."attachmentId"
        WHERE a."emailId" = ${scope.emailId}::uuid AND d.id = ${scope.documentId}::uuid
          AND c.revision = ${scope.revision ?? chunkingConfig.revision}
          AND c."contentSha256" = encode(sha256(convert_to(c.content, 'UTF8')), 'hex')
          AND c.id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) FOR SHARE OF c
      `;
      const byId = new Map(primary.map(chunk => [chunk.id, chunk]));
      if (primary.length !== expected.length || expected.some(chunk =>
        byId.get(chunk.id)?.chunkKey !== chunk.chunkKey || byId.get(chunk.id)?.contentSha256 !== chunk.contentSha256)) {
        throw new Error("Chunk content or revision changed before embedding persistence");
      }
      const values = batch.map(({ chunk, vector }) => Prisma.sql`(${randomUUID()}::uuid, ${chunk.id}::uuid, ${model},
        ${chunkingConfig.dimensions}::int, ${documentEmbeddingTask}, ${chunk.contentSha256}, ${vector.hash}, ${vector.text}::vector)`);
      const count = await tx.$executeRaw(Prisma.sql`
        INSERT INTO "ChunkEmbedding" (id, "chunkId", model, dimensions, "taskType", "contentSha256", "vectorSha256", embedding)
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("chunkId", model, "taskType") DO NOTHING
      `);
      const staged = auditEmbeddingRows(expected, await this.readRows(scope, tx, ids), model);
      if (!staged.complete || (count === batch.length && batch.some(({ chunk, vector }) =>
        staged.verified.get(chunk.id) !== vector.hash))) throw new Error("Staged embedding batch failed integrity checks");
      return count;
    });
    const committed = auditEmbeddingRows(expected, await this.readRows(scope, prisma, ids), model);
    if (!committed.complete) throw new Error("Committed embedding batch failed read-back");
    return inserted;
  }

  async reusePrimaryVectors(scope: EmbeddingScope, model: string) {
    if (!scope.revision || scope.revision === chunkingConfig.revision) throw new Error("Expected a supplemental chunk revision");
    return prisma.$executeRaw`
      INSERT INTO "ChunkEmbedding" (id, "chunkId", model, dimensions, "taskType", "contentSha256", "vectorSha256", embedding)
      SELECT gen_random_uuid(), dest.id, source.model, source.dimensions, source."taskType",
        dest."contentSha256", source."vectorSha256", source.embedding
      FROM "Chunk" dest JOIN "Document" d ON d.id = dest."documentId"
      JOIN "Attachment" a ON a.id = d."attachmentId"
      JOIN LATERAL (
        SELECT e.* FROM "Chunk" orig JOIN "ChunkEmbedding" e ON e."chunkId" = orig.id
        WHERE orig."documentId" = dest."documentId" AND orig.revision = ${chunkingConfig.revision}
          AND orig."contentSha256" = dest."contentSha256" AND orig.content = dest.content
          AND e."contentSha256" = dest."contentSha256" AND e.model = ${model}
          AND e.dimensions = ${chunkingConfig.dimensions} AND e."taskType" = ${documentEmbeddingTask}
          AND encode(sha256(vector_send(e.embedding)), 'hex') = e."vectorSha256"
          AND abs(vector_norm(e.embedding) - 1) <= 0.001
        ORDER BY orig.ordinal, orig.id LIMIT 1
      ) source ON true
      WHERE dest."documentId" = ${scope.documentId}::uuid AND a."emailId" = ${scope.emailId}::uuid
        AND dest.revision = ${scope.revision} AND encode(sha256(convert_to(dest.content, 'UTF8')), 'hex') = dest."contentSha256"
      ON CONFLICT ("chunkId", model, "taskType") DO NOTHING
    `;
  }
}
