-- CreateEnum
CREATE TYPE "FinancialCellStatus" AS ENUM ('CANDIDATE', 'NEEDS_REVIEW', 'MISSING', 'NON_NUMERIC');

-- CreateTable
CREATE TABLE "FinancialCell" (
    "id" UUID NOT NULL,
    "sourceUnitId" UUID NOT NULL,
    "revision" TEXT NOT NULL,
    "extractionHash" CHAR(64) NOT NULL,
    "rawValue" TEXT NOT NULL,
    "numericValue" TEXT,
    "scaledValue" TEXT,
    "currency" TEXT,
    "scale" TEXT,
    "isPercentage" BOOLEAN NOT NULL DEFAULT false,
    "rowHeaders" TEXT[],
    "columnHeaders" TEXT[],
    "headerUnitIds" UUID[],
    "pageNumbers" INTEGER[],
    "status" "FinancialCellStatus" NOT NULL,
    "reviewReasons" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinancialCell_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FinancialCell_status_idx" ON "FinancialCell"("status");

-- CreateIndex
CREATE INDEX "FinancialCell_currency_idx" ON "FinancialCell"("currency");

-- CreateIndex
CREATE UNIQUE INDEX "FinancialCell_sourceUnitId_revision_key" ON "FinancialCell"("sourceUnitId", "revision");

-- AddForeignKey
ALTER TABLE "FinancialCell" ADD CONSTRAINT "FinancialCell_sourceUnitId_fkey" FOREIGN KEY ("sourceUnitId") REFERENCES "SourceUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
