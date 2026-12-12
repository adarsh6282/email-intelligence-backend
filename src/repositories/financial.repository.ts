import { prisma } from "../config/database";

import {
  FinancialCleaningService,
  FINANCIAL_REVISION,
} from "../services/financial-cleaning.service";

type FinancialRecord = ReturnType<
  FinancialCleaningService["normalizeCells"]
>[number];

export class FinancialRepository {

  async saveRecords(
    batchId: string,
    records: FinancialRecord[]
  ) {

    await prisma.$transaction(async (tx) => {

      const batch =
        await tx.extractionBatch.findUniqueOrThrow({
          where: { id: batchId },
        });

      if (
        batch.status !== "COMPLETE" ||
        !batch.rawSha256 ||
        records.some(
          (record) =>
            record.extractionHash !== batch.rawSha256
        )
      ) {
        throw new Error("Invalid extraction batch");
      }

      // Insert without creating duplicate records

      for (let i = 0; i < records.length; i += 200) {

        await tx.financialCell.createMany({
          data: records.slice(i, i + 200),

          skipDuplicates: true,
        });
      }

      const stored = await tx.financialCell.findMany({
        where: {
          revision: FINANCIAL_REVISION,

          sourceUnit: {
            batchId,
          },
        },
      });

      this.verify(records, stored);

    }, { timeout: 60000 });

    // Verify committed database records

    const committed =
      await prisma.financialCell.findMany({
        where: {
          revision: FINANCIAL_REVISION,

          sourceUnit: {
            batchId,
          },
        },
      });

    this.verify(records, committed);

    return {
      total: committed.length,

      candidates: committed.filter(
        (item) => item.status === "CANDIDATE"
      ).length,

      needsReview: committed.filter(
        (item) => item.status === "NEEDS_REVIEW"
      ).length,

      missing: committed.filter(
        (item) => item.status === "MISSING"
      ).length,

      nonNumeric: committed.filter(
        (item) => item.status === "NON_NUMERIC"
      ).length,
    };
  }

  private verify(
    expected: FinancialRecord[],
    actual: FinancialRecord[]
  ) {

    if (expected.length !== actual.length) {
      throw new Error("Financial record count mismatch");
    }

    const storedById = new Map(
      actual.map(
        (record) => [record.sourceUnitId, record]
      )
    );

    for (const record of expected) {

      const stored = storedById.get(
        record.sourceUnitId
      );

      if (!stored) {
        throw new Error("Financial record missing");
      }

      const keys = Object.keys(
        record
      ) as (keyof FinancialRecord)[];

      for (const key of keys) {

        if (
          JSON.stringify(record[key]) !==
          JSON.stringify(stored[key])
        ) {
          throw new Error(
            `Financial record mismatch: ${key}`
          );
        }
      }
    }
  }
}