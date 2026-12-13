import { prisma } from "../config/database";
import type {
  SourceUnitInput,
} from "../types/source-unit.types";

const VERSION = "normalization-v1";

export class SourceUnitRepository {
  async verifyCommitted(batchId: string, units: SourceUnitInput[]) {
    this.verifyUnits(units, await prisma.sourceUnit.findMany({ where: { batchId } }));
  }
  async saveUnits(
    batchId: string,
    rawSha256: string,
    units: SourceUnitInput[]
  ) {
    if (units.some((unit) => unit.batchId !== batchId)) {
      throw new Error("Invalid source unit batch");
    }

    await prisma.$transaction(async (tx) => {
      const batch =
        await tx.extractionBatch.findUniqueOrThrow({
          where: { id: batchId },
        });

      if (
        batch.status !== "COMPLETE" ||
        batch.rawSha256 !== rawSha256
      ) {
        throw new Error("Extraction batch is invalid");
      }

      if (
        batch.normalizationVersion &&
        batch.normalizationVersion !== VERSION
      ) {
        throw new Error("Normalization version mismatch");
      }

      // Insert records without creating duplicates

      for (let i = 0; i < units.length; i += 200) {
        await tx.sourceUnit.createMany({
          data: units.slice(i, i + 200),
          skipDuplicates: true,
        });
      }

      const stored = await tx.sourceUnit.findMany({
        where: { batchId },
      });

      this.verifyUnits(units, stored);

      await tx.extractionBatch.update({
        where: { id: batchId },
        data: {
          normalizedAt:
            batch.normalizedAt ?? new Date(),

          normalizationVersion: VERSION,
        },
      });
    }, { timeout: 60000 });

    // Verify committed records again

    const committed = await prisma.sourceUnit.findMany({
      where: { batchId },
    });

    this.verifyUnits(units, committed);

    return {
      totalUnits: committed.length,

      textBlocks: committed.filter(
        (unit) => unit.type === "TEXT"
      ).length,

      tables: committed.filter(
        (unit) => unit.type === "TABLE"
      ).length,

      tableCells: committed.filter(
        (unit) => unit.type === "TABLE_CELL"
      ).length,

      pictures: committed.filter(
        (unit) => unit.type === "PICTURE"
      ).length,

      needsReview: committed.filter(
        (unit) => unit.needsReview
      ).length,
    };
  }

  private verifyUnits(
    expected: SourceUnitInput[],
    actual: SourceUnitInput[]
  ) {
    if (expected.length !== actual.length) {
      throw new Error("Source unit count mismatch");
    }

    const actualByKey = new Map(
      actual.map((unit) => [unit.sourceKey, unit])
    );

    for (const unit of expected) {
      const stored = actualByKey.get(unit.sourceKey);

      if (!stored) {
        throw new Error(
          `Source unit missing: ${unit.sourceKey}`
        );
      }

      const keys = Object.keys(
        unit
      ) as (keyof SourceUnitInput)[];

      for (const key of keys) {
        if (
          JSON.stringify(unit[key]) !==
          JSON.stringify(stored[key])
        ) {
          throw new Error(
            `Source unit mismatch: ${unit.sourceKey}, ${key}`
          );
        }
      }
    }
  }
}
