BEGIN;

DO $$
BEGIN
    IF current_database() <> 'email_intelligence_e2e' OR current_user <> 'email_e2e' THEN
        RAISE EXCEPTION 'The E2E schema may only be installed in the isolated test database';
    END IF;
END
$$;

-- The base migrations predate the current financial metadata and runtime tables.
ALTER TABLE "FinancialCell"
    ADD COLUMN IF NOT EXISTS "contextUnitIds" UUID[] DEFAULT ARRAY[]::UUID[],
    ADD COLUMN IF NOT EXISTS "measurementType" TEXT NOT NULL DEFAULT 'UNKNOWN',
    ADD COLUMN IF NOT EXISTS "tableKind" TEXT NOT NULL DEFAULT 'UNKNOWN';

CREATE TABLE IF NOT EXISTS "ChunkEmbedding" (
    "id" UUID PRIMARY KEY,
    "chunkId" UUID NOT NULL,
    "model" TEXT NOT NULL,
    "dimensions" INTEGER NOT NULL,
    "taskType" TEXT NOT NULL,
    "contentSha256" CHAR(64) NOT NULL,
    "vectorSha256" CHAR(64) NOT NULL,
    "embedding" vector(768) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChunkEmbedding_chunkId_fkey"
        FOREIGN KEY ("chunkId") REFERENCES "Chunk"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ChunkEmbedding_chunkId_model_taskType_key"
    ON "ChunkEmbedding" ("chunkId", "model", "taskType");
CREATE INDEX IF NOT EXISTS "ChunkEmbedding_model_taskType_idx"
    ON "ChunkEmbedding" ("model", "taskType");
CREATE INDEX IF NOT EXISTS "ChunkEmbedding_embedding_hnsw_idx"
    ON "ChunkEmbedding" USING hnsw ("embedding" vector_cosine_ops);

CREATE TABLE IF NOT EXISTS "AnswerRun" (
    "id" UUID PRIMARY KEY,
    "emailId" UUID NOT NULL,
    "evidenceRevision" CHAR(64) NOT NULL,
    "questionHash" CHAR(64) NOT NULL,
    "question" TEXT NOT NULL,
    "claims" JSONB,
    "failedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AnswerRun_emailId_fkey"
        FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "AnswerRun_emailId_evidenceRevision_questionHash_key"
    ON "AnswerRun" ("emailId", "evidenceRevision", "questionHash");

COMMIT;
