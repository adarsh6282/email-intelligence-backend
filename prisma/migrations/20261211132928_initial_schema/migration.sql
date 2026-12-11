CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "ProcessingStatus" AS ENUM ('RECEIVED', 'QUARANTINED', 'QUEUED', 'SCANNING', 'SCAN_FAILED', 'INFECTED', 'SCANNED_CLEAN', 'UPLOADING_TO_S3', 'STORED', 'EXTRACTING', 'CLEANING', 'VALIDATING', 'CHUNKING', 'EMBEDDING', 'INDEXING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "ScanOutcome" AS ENUM ('CLEAN', 'INFECTED', 'ERROR', 'LIMIT_EXCEEDED', 'INCOMPLETE');

-- CreateTable
CREATE TABLE "StoredFile" (
    "id" UUID NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "byteLength" INTEGER NOT NULL,
    "localKey" TEXT NOT NULL,
    "s3Bucket" TEXT,
    "s3Key" TEXT,
    "s3Version" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoredFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Email" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "originalFilename" TEXT,
    "messageId" TEXT,
    "subject" TEXT,
    "sender" TEXT,
    "bodyText" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Email_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attachment" (
    "id" UUID NOT NULL,
    "emailId" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "mimePart" TEXT NOT NULL,
    "filename" TEXT,
    "mediaType" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Attachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessingJob" (
    "id" UUID NOT NULL,
    "emailId" UUID NOT NULL,
    "status" "ProcessingStatus" NOT NULL DEFAULT 'RECEIVED',
    "queueJobId" UUID,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessingJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScanReceipt" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "scannedHash" CHAR(64) NOT NULL,
    "engine" TEXT NOT NULL,
    "signature" TEXT,
    "outcome" "ScanOutcome" NOT NULL,
    "detail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScanReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoredFile_localKey_key" ON "StoredFile"("localKey");

-- CreateIndex
CREATE INDEX "StoredFile_sha256_idx" ON "StoredFile"("sha256");

-- CreateIndex
CREATE UNIQUE INDEX "Email_fileId_key" ON "Email"("fileId");

-- CreateIndex
CREATE INDEX "Email_messageId_idx" ON "Email"("messageId");

-- CreateIndex
CREATE UNIQUE INDEX "Attachment_emailId_mimePart_key" ON "Attachment"("emailId", "mimePart");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessingJob_emailId_key" ON "ProcessingJob"("emailId");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessingJob_queueJobId_key" ON "ProcessingJob"("queueJobId");

-- CreateIndex
CREATE INDEX "ScanReceipt_fileId_idx" ON "ScanReceipt"("fileId");

-- AddForeignKey
ALTER TABLE "Email" ADD CONSTRAINT "Email_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "StoredFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_emailId_fkey" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "StoredFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessingJob" ADD CONSTRAINT "ProcessingJob_emailId_fkey" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScanReceipt" ADD CONSTRAINT "ScanReceipt_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "StoredFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
