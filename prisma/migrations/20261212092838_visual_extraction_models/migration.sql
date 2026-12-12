-- CreateTable
CREATE TABLE "PageVisualExtraction" (
    "id" UUID NOT NULL,
    "pageId" UUID NOT NULL,
    "inputKey" CHAR(64) NOT NULL,
    "sourceSha256" CHAR(64) NOT NULL,
    "primarySha256" CHAR(64) NOT NULL,
    "modelPreset" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "status" "RecoveryStatus" NOT NULL DEFAULT 'PENDING',
    "pictureCount" INTEGER NOT NULL DEFAULT 0,
    "chartCount" INTEGER NOT NULL DEFAULT 0,
    "rawJson" TEXT,
    "rawSha256" CHAR(64),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "needsReview" BOOLEAN NOT NULL DEFAULT true,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PageVisualExtraction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PageVisualExtraction_pageId_status_idx" ON "PageVisualExtraction"("pageId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PageVisualExtraction_pageId_inputKey_key" ON "PageVisualExtraction"("pageId", "inputKey");

-- AddForeignKey
ALTER TABLE "PageVisualExtraction" ADD CONSTRAINT "PageVisualExtraction_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "DocumentPage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
