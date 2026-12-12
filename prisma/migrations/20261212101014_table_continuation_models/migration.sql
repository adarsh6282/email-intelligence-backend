-- CreateEnum
CREATE TYPE "TableContinuationStatus" AS ENUM ('PENDING_REVIEW', 'CONFIRMED', 'REJECTED');

-- CreateTable
CREATE TABLE "TableContinuation" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "previousTableId" UUID NOT NULL,
    "nextTableId" UUID NOT NULL,
    "previousPage" INTEGER NOT NULL,
    "nextPage" INTEGER NOT NULL,
    "previousBatchHash" CHAR(64) NOT NULL,
    "nextBatchHash" CHAR(64) NOT NULL,
    "revision" TEXT NOT NULL,
    "status" "TableContinuationStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "evidenceJson" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TableContinuation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TableContinuation_documentId_status_idx" ON "TableContinuation"("documentId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "TableContinuation_previousTableId_nextTableId_revision_key" ON "TableContinuation"("previousTableId", "nextTableId", "revision");

-- AddForeignKey
ALTER TABLE "TableContinuation" ADD CONSTRAINT "TableContinuation_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TableContinuation" ADD CONSTRAINT "TableContinuation_previousTableId_fkey" FOREIGN KEY ("previousTableId") REFERENCES "SourceUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TableContinuation" ADD CONSTRAINT "TableContinuation_nextTableId_fkey" FOREIGN KEY ("nextTableId") REFERENCES "SourceUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
