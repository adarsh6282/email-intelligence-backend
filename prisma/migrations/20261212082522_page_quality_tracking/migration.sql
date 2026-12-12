-- CreateEnum
CREATE TYPE "PageQualityStatus" AS ENUM ('NOT_CHECKED', 'CHECKS_PASSED', 'NEEDS_REVIEW');

-- AlterTable
ALTER TABLE "DocumentPage" ADD COLUMN     "qualityCheckedAt" TIMESTAMP(3),
ADD COLUMN     "qualityReport" JSONB,
ADD COLUMN     "qualityStatus" "PageQualityStatus" NOT NULL DEFAULT 'NOT_CHECKED';
