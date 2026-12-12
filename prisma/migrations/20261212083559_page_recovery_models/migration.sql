-- CreateEnum
CREATE TYPE "RecoveryStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETE', 'FAILED');

-- CreateTable
CREATE TABLE "PageRecovery" (
    "id" UUID NOT NULL,
    "pageId" UUID NOT NULL,
    "variantKey" CHAR(64) NOT NULL,
    "rotation" INTEGER NOT NULL,
    "status" "RecoveryStatus" NOT NULL DEFAULT 'PENDING',
    "imageSha256" CHAR(64) NOT NULL,
    "imageBytes" BYTEA NOT NULL,
    "metadata" JSONB NOT NULL,
    "rawJson" TEXT,
    "rawSha256" CHAR(64),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PageRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PageRecovery_pageId_status_idx" ON "PageRecovery"("pageId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PageRecovery_pageId_variantKey_key" ON "PageRecovery"("pageId", "variantKey");

-- AddForeignKey
ALTER TABLE "PageRecovery" ADD CONSTRAINT "PageRecovery_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "DocumentPage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
