-- CreateEnum
CREATE TYPE "ChunkType" AS ENUM ('NARRATIVE', 'TABLE', 'CHART', 'PICTURE', 'EMAIL');

-- CreateTable
CREATE TABLE "Chunk" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "chunkKey" CHAR(64) NOT NULL,
    "revision" TEXT NOT NULL,
    "type" "ChunkType" NOT NULL,
    "content" TEXT NOT NULL,
    "contentSha256" CHAR(64) NOT NULL,
    "tokenCount" INTEGER NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "pageNumbers" INTEGER[],
    "sourceUnitIds" UUID[],
    "threadSegmentId" UUID,
    "visualExtractionId" UUID,
    "evidenceJson" TEXT NOT NULL,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Chunk_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Chunk_documentId_type_idx" ON "Chunk"("documentId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Chunk_documentId_revision_chunkKey_key" ON "Chunk"("documentId", "revision", "chunkKey");

-- AddForeignKey
ALTER TABLE "Chunk" ADD CONSTRAINT "Chunk_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
