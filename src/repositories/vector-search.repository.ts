import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { chunkingConfig } from "../config/chunking";
import { EmbeddingService } from "../services/embedding.service";
import { assertDigest } from "../services/embedding-indexing.service";
import type { ChunkType } from "../types/chunking.types";
import { encodeVector } from "../utils/embedding-integrity";
import type { financialChunkCell } from "../utils/financial-retrieval";
import type { EmbeddingScope } from "./embedding.repository";

interface EvidenceRow {
  chunkId: string; content: string; evidenceJson: string; type: ChunkType;
  pageNumbers: number[]; sourceUnitIds: string[]; threadSegmentId: string | null; needsReview: boolean;
  visualExtractionId: string | null;
}
interface SearchRow extends EvidenceRow {
  documentId: string; revision: string; chunkKey: string; contentSha256: string; similarity: number;
}
type Identity = Awaited<ReturnType<EmbeddingService["identity"]>>;
type ExpectedModel = Pick<Identity, "model" | "digest" | "dimensions">;
type Plan = { "Node Type": string; "Index Name"?: string; Plans?: Plan[] };
type Explain = { Plan: Plan; "Planning Time": number; "Execution Time": number };

export function vectorSearchSql(scope: EmbeddingScope, vector: string, identity: Identity, limit: number) {
  return Prisma.sql`
    SELECT c.id AS "chunkId", c."documentId", c.revision, c."chunkKey", c."contentSha256", c.content, c."evidenceJson", c.type::text AS type,
      c."pageNumbers", c."sourceUnitIds", c."threadSegmentId", c."visualExtractionId", c."needsReview",
      1 - (e.embedding <=> ${vector}::vector) AS similarity
    FROM "ChunkEmbedding" e JOIN "Chunk" c ON c.id = e."chunkId"
    JOIN "Document" d ON d.id = c."documentId" JOIN "Attachment" a ON a.id = d."attachmentId"
    WHERE a."emailId" = ${scope.emailId}::uuid AND d.id = ${scope.documentId}::uuid AND c.revision = ${scope.revision ?? chunkingConfig.revision}
      AND e.model = ${identity.storageIdentity} AND e.dimensions = ${identity.dimensions}::int
      AND e."taskType" = 'RETRIEVAL_DOCUMENT' AND e."contentSha256" = c."contentSha256"
      AND c."contentSha256" = encode(sha256(convert_to(c.content, 'UTF8')), 'hex')
      AND e."vectorSha256" = encode(sha256(vector_send(e.embedding)), 'hex')
      AND vector_norm(e.embedding) > 0
      AND c."evidenceJson"::jsonb ->> 'modelDigest' = ${identity.digest}
      AND c."evidenceJson"::jsonb ->> 'model' = ${identity.model}
    ORDER BY e.embedding <=> ${vector}::vector LIMIT ${limit}::int
  `;
}

export function presentSearchRow<T extends EvidenceRow>({ evidenceJson, ...row }: T) {
  const evidence = JSON.parse(evidenceJson);
  const financial = (evidence.financialCells ?? []) as (Partial<ReturnType<typeof financialChunkCell>["evidence"]> & {
    context?: { id: string; label: string | null; text: string | null; pages: number[] }[];
  })[];
  return { ...row, evidence, financialEvidence: financial.map(cell => {
    const labels = [...new Set([...(cell.rowHeaders ?? []), ...(cell.columnHeaders ?? [])])];
    return {
      ...cell,
      yearLabels: labels.filter(label => /\b(?:19|20)\d{2}\b/.test(label)),
      scopeLabels: labels.filter(label => /\b(?:group|core|departmental agenc(?:y|ies)|departmental group)\b/i.test(label)),
      verifiedCalculationInput: false as const,
    };
  }), verifiedCalculationInput: false as const };
}

export function compareNeighbors(exact: { chunkId: string }[], approximate: { chunkId: string }[]) {
  const ids = new Set(approximate.map(row => row.chunkId));
  const overlap = exact.filter(row => ids.has(row.chunkId)).length;
  return { overlap, exactCount: exact.length, approximateCount: approximate.length,
    recallAtK: exact.length ? overlap / exact.length : null };
}

function indexNames(plan: Plan): string[] {
  return [...(plan["Index Name"] ? [plan["Index Name"]] : []), ...(plan.Plans ?? []).flatMap(indexNames)];
}

export class VectorSearchRepository {
  constructor(private readonly embeddings = new EmbeddingService()) {}

  private async query(scope: EmbeddingScope, query: string, limit: number, signal?: AbortSignal, expectedModel?: ExpectedModel) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid search limit");
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (!uuid.test(scope.emailId) || !uuid.test(scope.documentId)) throw new Error("Invalid search scope");
    const identity = await this.embeddings.identity(signal);
    if (expectedModel && (identity.model !== expectedModel.model || identity.digest !== expectedModel.digest ||
        identity.dimensions !== expectedModel.dimensions)) throw new Error("Local query model differs from the verified chunk revision");
    const vector = encodeVector(await this.embeddings.embed(query, "RETRIEVAL_QUERY", signal));
    await assertDigest(this.embeddings.client, identity.model, identity.digest, signal);
    return vectorSearchSql(scope, vector.text, identity, limit);
  }

  async search(scope: EmbeddingScope, query: string, limit = 5, signal?: AbortSignal, expectedModel?: ExpectedModel) {
    const sql = await this.query(scope, query, limit, signal, expectedModel);
    return (await prisma.$queryRaw<SearchRow[]>(sql)).map(presentSearchRow);
  }

  async compare(scope: EmbeddingScope, query: string, limit = 5, signal?: AbortSignal) {
    const sql = await this.query(scope, query, limit, signal);
    return prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL enable_indexscan = off`;
      await tx.$executeRaw`SET LOCAL enable_indexonlyscan = off`;
      await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
      await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
      const run = async () => {
        signal?.throwIfAborted();
        const plans = await tx.$queryRaw<{ "QUERY PLAN": Explain[] }[]>(Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
        const plan = plans[0]?.["QUERY PLAN"]?.[0];
        if (!plan) throw new Error("PostgreSQL did not return an execution plan");
        const results = (await tx.$queryRaw<SearchRow[]>(sql)).map(presentSearchRow);
        return { results, plan, indexes: indexNames(plan.Plan) };
      };
      const exact = await run();
      await tx.$executeRaw`SET LOCAL enable_indexscan = on`;
      await tx.$executeRaw`SET LOCAL enable_indexonlyscan = on`;
      await tx.$executeRaw`SET LOCAL enable_bitmapscan = on`;
      await tx.$executeRaw`SET LOCAL enable_nestloop = on`;
      // Prefer the index for this diagnostic. Observed plans determine whether the run was approximate.
      await tx.$executeRaw`SET LOCAL enable_sort = off`;
      await tx.$executeRaw`SET LOCAL hnsw.ef_search = 80`;
      await tx.$executeRaw`SET LOCAL hnsw.iterative_scan = 'strict_order'`;
      const approximate = await run();
      const hnswUsed = approximate.indexes.includes("ChunkEmbedding_embedding_hnsw_idx");
      const metrics = compareNeighbors(exact.results, approximate.results);
      return { exact, approximate, ...metrics, hnswUsed, recallAtK: hnswUsed ? metrics.recallAtK : null };
    }, { timeout: 60_000, isolationLevel: "RepeatableRead" });
  }
}
