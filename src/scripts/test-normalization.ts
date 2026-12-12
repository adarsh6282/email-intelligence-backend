import { createHash } from "node:crypto";

import { prisma } from "../config/database";

import {
  NormalizationService,
} from "../services/normalization.service";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

import {
  SourceUnitRepository,
} from "../repositories/source-unit.repository";

const testNormalization = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const normalizationService =
    new NormalizationService();

  const extractionRepository =
    new ExtractionRepository();

  const sourceUnitRepository =
    new SourceUnitRepository();

  const documents = await prisma.document.findMany({
    where: {
      attachment: {
        emailId,
      },
    },
    include: {
      extractionBatches: {
        where: {
          status: "COMPLETE",
        },
        orderBy: {
          startPage: "asc",
        },
        select: {
          id: true,
          startPage: true,
          endPage: true,
        },
      },
    },
  });

  if (documents.length !== 1) {
    throw new Error("Expected one PDF document");
  }

  const document = documents[0]!;

  if (document.extractionBatches.length === 0) {
    throw new Error("No completed extraction batches");
  }

  for (const batch of document.extractionBatches) {
    // Verify original stored extraction

    await extractionRepository.verifyBatch(batch.id);

    const stored =
      await prisma.extractionBatch.findUniqueOrThrow({
        where: { id: batch.id },
      });

    if (!stored.rawJson || !stored.rawSha256) {
      throw new Error("Missing raw extraction data");
    }

    const hash = createHash("sha256")
      .update(stored.rawJson, "utf8")
      .digest("hex");

    if (hash !== stored.rawSha256) {
      throw new Error("Raw extraction integrity failed");
    }

    // Normalize source units

    const units = normalizationService.normalizeBatch(
      batch.id,
      stored.rawJson,
      batch.startPage,
      batch.endPage
    );

    // Persist and verify

    const result =
      await sourceUnitRepository.saveUnits(
        batch.id,
        stored.rawSha256,
        units
      );

    console.log(
      `Pages ${batch.startPage}-${batch.endPage}:`,
      result
    );
  }

  const progress =
    await extractionRepository.getProgress(document.id);

  const normalizedBatches =
    await prisma.extractionBatch.count({
      where: {
        documentId: document.id,
        status: "COMPLETE",
        normalizationVersion: "normalization-v1",
        normalizedAt: {
          not: null,
        },
      },
    });

  console.log("Normalization finished");

  console.log({
    documentId: document.id,
    extractedPages: progress.extractedPages,
    totalPages: document.totalPages,
    normalizedBatches,

    complete:
      progress.complete &&
      normalizedBatches === progress.totalBatches,
  });
};

testNormalization()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });