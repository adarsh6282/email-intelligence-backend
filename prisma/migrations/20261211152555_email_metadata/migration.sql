-- AlterTable
ALTER TABLE "Email" ADD COLUMN     "bcc" TEXT,
ADD COLUMN     "bodyHtml" TEXT,
ADD COLUMN     "cc" TEXT,
ADD COLUMN     "inReplyTo" TEXT,
ADD COLUMN     "rawHeaders" JSONB,
ADD COLUMN     "recipients" TEXT,
ADD COLUMN     "references" TEXT;
