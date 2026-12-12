-- CreateEnum
CREATE TYPE "EmailSegmentType" AS ENUM ('CURRENT_MESSAGE', 'QUOTED_MESSAGE', 'UNATTRIBUTED');

-- CreateTable
CREATE TABLE "EmailThreadSegment" (
    "id" UUID NOT NULL,
    "emailId" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "revision" TEXT NOT NULL,
    "type" "EmailSegmentType" NOT NULL,
    "sender" TEXT,
    "recipients" TEXT,
    "subject" TEXT,
    "dateRaw" TEXT,
    "sentAt" TIMESTAMP(3),
    "attributionRaw" TEXT,
    "rawText" TEXT NOT NULL,
    "sourceStart" INTEGER NOT NULL,
    "sourceEnd" INTEGER NOT NULL,
    "sourceSha256" CHAR(64) NOT NULL,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "reviewReasons" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailThreadSegment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EmailThreadSegment_emailId_sentAt_idx" ON "EmailThreadSegment"("emailId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailThreadSegment_emailId_ordinal_revision_key" ON "EmailThreadSegment"("emailId", "ordinal", "revision");

-- AddForeignKey
ALTER TABLE "EmailThreadSegment" ADD CONSTRAINT "EmailThreadSegment_emailId_fkey" FOREIGN KEY ("emailId") REFERENCES "Email"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
