-- CreateEnum
CREATE TYPE "ValidationStatus" AS ENUM ('BLOCKED', 'REVIEW_REQUIRED', 'CHECKS_PASSED');

-- CreateTable
CREATE TABLE "ValidationRun" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "revision" TEXT NOT NULL,
    "status" "ValidationStatus" NOT NULL,
    "totalPages" INTEGER NOT NULL,
    "checkedPages" INTEGER NOT NULL,
    "blockingCount" INTEGER NOT NULL,
    "reviewCount" INTEGER NOT NULL,
    "reportJson" TEXT NOT NULL,
    "reportSha256" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ValidationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ValidationRun_documentId_createdAt_idx" ON "ValidationRun"("documentId", "createdAt");

-- AddForeignKey
ALTER TABLE "ValidationRun" ADD CONSTRAINT "ValidationRun_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
