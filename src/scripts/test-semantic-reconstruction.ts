import { prisma } from "../config/database";

import {
  SemanticReconstructionService,
} from "../services/semantic-reconstruction.service";

import {
  SemanticReconstructionRepository,
} from "../repositories/semantic-reconstruction.repository";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

import type {
  TableStructure,
  TableHeader,
} from "../types/semantic-reconstruction.types";

const testReconstruction = async () => {

  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const reconstructionService =
    new SemanticReconstructionService();

  const reconstructionRepository =
    new SemanticReconstructionRepository();

  const extractionRepository =
    new ExtractionRepository();

  // 1. Retrieve document

  const documents = await prisma.document.findMany({
    where: {
      attachment: {
        emailId,
      },
    },
  });

  if (documents.length !== 1) {
    throw new Error("Expected one PDF document");
  }

  const document = documents[0]!;

  // 2. Retrieve normalized batches

  const batches = await prisma.extractionBatch.findMany({
    where: {
      documentId: document.id,
      status: "COMPLETE",
      normalizationVersion: "normalization-v1",
      normalizedAt: {
        not: null,
      },
    },

    select: {
      id: true,
      rawSha256: true,
    },
  });

  if (batches.length === 0) {
    throw new Error("No normalized batches available");
  }

  const tables: TableStructure[] = [];

  // 3. Read tables and associated cells

  for (const batch of batches) {

    await extractionRepository.verifyBatch(batch.id);

    if (!batch.rawSha256) {
      throw new Error("Extraction hash missing");
    }

    const units = await prisma.sourceUnit.findMany({
      where: {
        batchId: batch.id,

        type: {
          in: ["TABLE", "TABLE_CELL"],
        },
      },
    });

    const tableUnits = units.filter(
      (unit) => unit.type === "TABLE"
    );

    const cellUnits = units.filter(
      (unit) => unit.type === "TABLE_CELL"
    );

    for (const table of tableUnits) {

      const raw = JSON.parse(table.rawJson);

      const rowCount = raw.data?.num_rows;
      const columnCount = raw.data?.num_cols;

      if (
        !Number.isSafeInteger(rowCount) ||
        !Number.isSafeInteger(columnCount) ||
        rowCount <= 0 ||
        columnCount <= 0
      ) {
        throw new Error("Invalid table dimensions");
      }

      const headers: TableHeader[] = [];

      // Retrieve column headings

      const headerCells = cellUnits.filter(
        (cell) =>
          cell.parentSourceKey === table.sourceKey &&
          cell.isColumnHeader === true
      );

      for (const cell of headerCells) {

        if (
          cell.rowStart === null ||
          cell.columnStart === null ||
          cell.columnEnd === null
        ) {
          throw new Error("Invalid table header");
        }

        headers.push({
          text: cell.rawText ?? "",

          rowStart: cell.rowStart,

          columnStart: cell.columnStart,
          columnEnd: cell.columnEnd,
        });
      }

      tables.push({
        id: table.id,
        batchId: batch.id,
        batchHash: batch.rawSha256,

        pageNumbers: table.pageNumbers,
        readingOrder: table.readingOrder,

        rowCount,
        columnCount,

        headers,
      });
    }
  }

  // 4. Detect relationships

  const result =
    reconstructionService.detectContinuations(
      document.id,
      tables,
      document.totalPages
    );

  // 5. Persist relationships

  const persisted =
    await reconstructionRepository.saveContinuations(
      result.candidates
    );

  console.log({
    documentId: document.id,

    totalPages: document.totalPages,

    totalTables: tables.length,

    continuationCandidates:
      result.candidates.length,

    ambiguousPages:
      result.ambiguousPages,

    ...persisted,
  });

  for (const candidate of result.candidates) {

    console.log({
      previousPage: candidate.previousPage,
      nextPage: candidate.nextPage,

      evidence: JSON.parse(
        candidate.evidenceJson
      ),
    });
  }
};

testReconstruction()
  .catch((error) => {
    console.error(error);

    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });