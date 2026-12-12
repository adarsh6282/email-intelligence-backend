import { prisma } from "../config/database";

import {
  FinancialCleaningService,
} from "../services/financial-cleaning.service";

import {
  FinancialRepository,
} from "../repositories/financial.repository";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

const testFinancialCleaning = async () => {

  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const cleaningService =
    new FinancialCleaningService();

  const financialRepository =
    new FinancialRepository();

  const extractionRepository =
    new ExtractionRepository();

  // 1. Retrieve completed normalized batches

  const batches =
    await prisma.extractionBatch.findMany({
      where: {
        document: {
          attachment: {
            emailId,
          },
        },

        status: "COMPLETE",

        normalizationVersion: "normalization-v1",

        normalizedAt: {
          not: null,
        },
      },

      select: {
        id: true,
        startPage: true,
        endPage: true,
        rawSha256: true,
      },

      orderBy: {
        startPage: "asc",
      },
    });

  if (batches.length === 0) {
    throw new Error("No normalized extraction batches");
  }

  // 2. Process stored table cells

  for (const batch of batches) {

    await extractionRepository.verifyBatch(batch.id);

    if (!batch.rawSha256) {
      throw new Error("Missing extraction hash");
    }

    const cells = await prisma.sourceUnit.findMany({
      where: {
        batchId: batch.id,
        type: "TABLE_CELL",
      },
    });

    const records =
      cleaningService.normalizeCells(
        cells,
        batch.rawSha256
      );

    const result =
      await financialRepository.saveRecords(
        batch.id,
        records
      );

    console.log(
      `Pages ${batch.startPage}-${batch.endPage}:`,
      result
    );
  }

  console.log("Financial cleaning completed");
};

testFinancialCleaning()
  .catch((error) => {
    console.error(error);

    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });