-- CreateEnum
CREATE TYPE "DocumentInspectionStatus" AS ENUM ('PENDING', 'COMPLETE', 'INCOMPLETE');

-- CreateEnum
CREATE TYPE "PageInspectionStatus" AS ENUM ('ENUMERATED', 'FAILED');

-- CreateEnum
CREATE TYPE "PageExtractionStatus" AS ENUM ('PENDING', 'EXTRACTING', 'EXTRACTED', 'FAILED');

-- CreateTable
CREATE TABLE "Document" (
    "id" UUID NOT NULL,
    "attachmentId" UUID NOT NULL,
    "sourceSha256" CHAR(64) NOT NULL,
    "filename" TEXT,
    "totalPages" INTEGER NOT NULL,
    "inspectionStatus" "DocumentInspectionStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocumentPage" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "pageNumber" INTEGER NOT NULL,
    "width" DOUBLE PRECISION,
    "height" DOUBLE PRECISION,
    "rotation" INTEGER,
    "nativeTextLength" INTEGER,
    "requiresOCR" BOOLEAN,
    "inspectionStatus" "PageInspectionStatus" NOT NULL,
    "inspectionError" TEXT,
    "extractionStatus" "PageExtractionStatus" NOT NULL DEFAULT 'PENDING',
    "extractionError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DocumentPage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Document_attachmentId_key" ON "Document"("attachmentId");

-- CreateIndex
CREATE INDEX "DocumentPage_documentId_extractionStatus_idx" ON "DocumentPage"("documentId", "extractionStatus");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentPage_documentId_pageNumber_key" ON "DocumentPage"("documentId", "pageNumber");

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "Attachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentPage" ADD CONSTRAINT "DocumentPage_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
