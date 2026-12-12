-- CreateEnum
CREATE TYPE "SourceUnitType" AS ENUM ('TEXT', 'TABLE', 'TABLE_CELL', 'PICTURE');

-- AlterTable
ALTER TABLE "ExtractionBatch" ADD COLUMN     "normalizationVersion" TEXT,
ADD COLUMN     "normalizedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SourceUnit" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "parentSourceKey" TEXT,
    "type" "SourceUnitType" NOT NULL,
    "label" TEXT NOT NULL,
    "pageNumbers" INTEGER[],
    "readingOrder" INTEGER,
    "rawText" TEXT,
    "cleanText" TEXT,
    "rowStart" INTEGER,
    "rowEnd" INTEGER,
    "columnStart" INTEGER,
    "columnEnd" INTEGER,
    "isColumnHeader" BOOLEAN,
    "isRowHeader" BOOLEAN,
    "provenanceJson" TEXT NOT NULL,
    "rawJson" TEXT NOT NULL,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "reviewReasons" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourceUnit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SourceUnit_batchId_type_idx" ON "SourceUnit"("batchId", "type");

-- CreateIndex
CREATE INDEX "SourceUnit_needsReview_idx" ON "SourceUnit"("needsReview");

-- CreateIndex
CREATE UNIQUE INDEX "SourceUnit_batchId_sourceKey_key" ON "SourceUnit"("batchId", "sourceKey");

-- AddForeignKey
ALTER TABLE "SourceUnit" ADD CONSTRAINT "SourceUnit_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ExtractionBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
