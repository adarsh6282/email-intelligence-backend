import { prisma } from "../config/database";

import type {
  TableContinuationInput,
} from "../types/semantic-reconstruction.types";

export class SemanticReconstructionRepository {

  async saveContinuations(
    candidates: TableContinuationInput[]
  ) {

    for (const candidate of candidates) {

      await prisma.$transaction(async (tx) => {

        const previous =
          await tx.sourceUnit.findUniqueOrThrow({
            where: {
              id: candidate.previousTableId,
            },
            include: {
              batch: true,
            },
          });

        const next =
          await tx.sourceUnit.findUniqueOrThrow({
            where: {
              id: candidate.nextTableId,
            },
            include: {
              batch: true,
            },
          });

        // Verify source relationships

        if (
          previous.type !== "TABLE" ||
          next.type !== "TABLE" ||

          previous.batch.documentId !==
            candidate.documentId ||

          next.batch.documentId !==
            candidate.documentId ||

          previous.batch.status !== "COMPLETE" ||
          next.batch.status !== "COMPLETE" ||

          previous.batch.rawSha256 !==
            candidate.previousBatchHash ||

          next.batch.rawSha256 !==
            candidate.nextBatchHash ||

          !previous.pageNumbers.includes(
            candidate.previousPage
          ) ||

          !next.pageNumbers.includes(
            candidate.nextPage
          ) ||

          candidate.nextPage !==
            candidate.previousPage + 1
        ) {
          throw new Error(
            "Invalid table continuation relationship"
          );
        }

        // Create or reuse relationship

        await tx.tableContinuation.upsert({
          where: {
            previousTableId_nextTableId_revision: {
              previousTableId:
                candidate.previousTableId,

              nextTableId:
                candidate.nextTableId,

              revision: candidate.revision,
            },
          },

          update: {},

          create: candidate,
        });
      });

      // Verify committed record

      const stored =
        await prisma.tableContinuation.findUniqueOrThrow({
          where: {
            previousTableId_nextTableId_revision: {
              previousTableId:
                candidate.previousTableId,

              nextTableId:
                candidate.nextTableId,

              revision: candidate.revision,
            },
          },
        });

      const keys = Object.keys(candidate) as
        (keyof TableContinuationInput)[];

      for (const key of keys) {

        if (stored[key] !== candidate[key]) {
          throw new Error(
            `Continuation readback failed: ${key}`
          );
        }
      }
    }

    return {
      persistedContinuations: candidates.length,
    };
  }
}