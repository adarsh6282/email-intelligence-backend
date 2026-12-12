-- CreateEnum
CREATE TYPE "ExtractionBatchStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETE', 'FAILED');

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "extractionBatchSize" INTEGER;

-- AlterTable
ALTER TABLE "DocumentPage" ADD COLUMN     "extractionBatchId" UUID;

-- CreateTable
CREATE TABLE "ExtractionBatch" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "startPage" INTEGER NOT NULL,
    "endPage" INTEGER NOT NULL,
    "status" "ExtractionBatchStatus" NOT NULL DEFAULT 'PENDING',
    "rawJson" TEXT,
    "rawSha256" CHAR(64),
    "processingSeconds" DOUBLE PRECISION,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExtractionBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExtractionBatch_documentId_status_idx" ON "ExtractionBatch"("documentId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ExtractionBatch_documentId_startPage_endPage_key" ON "ExtractionBatch"("documentId", "startPage", "endPage");

-- AddForeignKey
ALTER TABLE "DocumentPage" ADD CONSTRAINT "DocumentPage_extractionBatchId_fkey" FOREIGN KEY ("extractionBatchId") REFERENCES "ExtractionBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExtractionBatch" ADD CONSTRAINT "ExtractionBatch_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
