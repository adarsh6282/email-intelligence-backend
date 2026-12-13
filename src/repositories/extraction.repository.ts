import { createHash } from "node:crypto";
import { prisma } from "../config/database";
import type { DoclingResponse } from "../types/docling.types";

const hashJson = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

export class ExtractionRepository {

  // 1. Prepare batches

  async prepareBatches(
    attachmentId: string,
    sha256: string,
    batchSize: number
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new Error("Invalid batch size");
    }

    return prisma.$transaction(async (tx) => {
      const document = await tx.document.findUniqueOrThrow({
        where: { attachmentId },
        include: {
          pages: {
            orderBy: { pageNumber: "asc" },
          },
        },
      });

      if (
        document.sourceSha256 !== sha256 ||
        document.inspectionStatus !== "COMPLETE"
      ) {
        throw new Error("Document inspection is incomplete or invalid");
      }

      if (
        document.pages.length !== document.totalPages ||
        document.pages.some(
          (page, index) =>
            page.pageNumber !== index + 1 ||
            page.inspectionStatus !== "ENUMERATED"
        )
      ) {
        throw new Error("Invalid document page coverage");
      }

      await tx.document.updateMany({
        where: {
          id: document.id,
          extractionBatchSize: null,
        },
        data: {
          extractionBatchSize: batchSize,
        },
      });

      const current = await tx.document.findUniqueOrThrow({
        where: { id: document.id },
      });

      const committedBatchSize = current.extractionBatchSize;
      if (!committedBatchSize || !Number.isSafeInteger(committedBatchSize) || committedBatchSize <= 0) {
        throw new Error("Missing valid extraction batch plan");
      }

      const batches: {
        documentId: string;
        startPage: number;
        endPage: number;
      }[] = [];

      for (
        let start = 1;
        start <= document.totalPages;
        start += committedBatchSize
      ) {
        batches.push({
          documentId: document.id,
          startPage: start,
          endPage: Math.min(
            start + committedBatchSize - 1,
            document.totalPages
          ),
        });
      }

      await tx.extractionBatch.createMany({
        data: batches,
        skipDuplicates: true,
      });

      const storedBatches = await tx.extractionBatch.findMany({
        where: {
          documentId: document.id,
        },
        select: {
          id: true,
          startPage: true,
          endPage: true,
          status: true,
        },
        orderBy: {
          startPage: "asc",
        },
      });

      if (
        storedBatches.length !== batches.length ||
        storedBatches.some(
          (batch, index) =>
            batch.startPage !== batches[index]!.startPage ||
            batch.endPage !== batches[index]!.endPage
        )
      ) {
        throw new Error("Invalid extraction batch plan");
      }

      return {
        documentId: document.id,
        totalPages: document.totalPages,
        batches: storedBatches,
      };
    }, { timeout: 30000 });
  }

  // 2. Claim a batch

  async claimBatch(batchId: string) {
    return prisma.$transaction(async (tx) => {
      const batch = await tx.extractionBatch.findUniqueOrThrow({
        where: { id: batchId },
      });

      const claimed = await tx.extractionBatch.updateMany({
        where: {
          id: batchId,
          status: {
            in: ["PENDING", "FAILED"],
          },
          attempts: { lt: 3 },
        },
        data: {
          status: "PROCESSING",
          attempts: {
            increment: 1,
          },
          error: null,
        },
      });

      if (claimed.count !== 1) {
        throw new Error("Batch is not available");
      }

      const pages = await tx.documentPage.updateMany({
        where: {
          documentId: batch.documentId,
          pageNumber: {
            gte: batch.startPage,
            lte: batch.endPage,
          },
          inspectionStatus: "ENUMERATED",
          extractionStatus: {
            in: ["PENDING", "FAILED"],
          },
          extractionBatchId: null,
        },
        data: {
          extractionStatus: "EXTRACTING",
          extractionError: null,
        },
      });

      if (
        pages.count !== batch.endPage - batch.startPage + 1
      ) {
        throw new Error("Batch page claim failed");
      }

      return batch;
    });
  }

  // 3. Save completed extraction

  async completeBatch(
    batchId: string,
    result: DoclingResponse
  ) {
    const rawJson = JSON.stringify(result);
    const rawSha256 = hashJson(rawJson);

    await prisma.$transaction(async (tx) => {
      const batch = await tx.extractionBatch.findUniqueOrThrow({
        where: { id: batchId },
      });

      const expectedPages = Array.from(
        { length: batch.endPage - batch.startPage + 1 },
        (_, index) => batch.startPage + index
      );

      const extractedPages = Object.keys(
        result.document.json_content.pages
      )
        .map(Number)
        .sort((a, b) => a - b);

      if (
        result.status !== "success" ||
        (result.errors?.length ?? 0) > 0 ||
        JSON.stringify(extractedPages) !==
          JSON.stringify(expectedPages)
      ) {
        throw new Error("Invalid extraction result");
      }

      const updated = await tx.extractionBatch.updateMany({
        where: {
          id: batchId,
          status: "PROCESSING",
        },
        data: {
          status: "COMPLETE",
          rawJson,
          rawSha256,
          processingSeconds: result.processing_time,
          error: null,
        },
      });

      if (updated.count !== 1) {
        throw new Error("Batch completion failed");
      }

      const pages = await tx.documentPage.updateMany({
        where: {
          documentId: batch.documentId,
          pageNumber: {
            gte: batch.startPage,
            lte: batch.endPage,
          },
          extractionStatus: "EXTRACTING",
        },
        data: {
          extractionStatus: "EXTRACTED",
          extractionBatchId: batchId,
          extractionError: null,
        },
      });

      if (
        pages.count !== batch.endPage - batch.startPage + 1
      ) {
        throw new Error("Page persistence failed");
      }
    }, { timeout: 30000 });

    await this.verifyBatch(batchId, rawSha256);
  }

  // 4. Verify persisted batch

  async verifyBatch(
    batchId: string,
    expectedHash?: string
  ) {
    const batch = await prisma.extractionBatch.findUniqueOrThrow({
      where: { id: batchId },
      include: {
        pages: {
          orderBy: {
            pageNumber: "asc",
          },
        },
      },
    });

    if (
      batch.status !== "COMPLETE" ||
      !batch.rawJson ||
      !batch.rawSha256 ||
      hashJson(batch.rawJson) !== batch.rawSha256 ||
      (expectedHash && expectedHash !== batch.rawSha256)
    ) {
      throw new Error("Stored batch integrity check failed");
    }

    const expectedPages = Array.from(
      {
        length: batch.endPage - batch.startPage + 1,
      },
      (_, index) => batch.startPage + index
    );

    if (
      batch.pages.length !== expectedPages.length ||
      batch.pages.some(
        (page, index) =>
          page.documentId !== batch.documentId ||
          page.pageNumber !== expectedPages[index] ||
          page.extractionStatus !== "EXTRACTED"
      )
    ) {
      throw new Error("Stored page coverage mismatch");
    }

    const result = JSON.parse(
      batch.rawJson
    ) as DoclingResponse;

    const extractedPages = Object.keys(
      result.document.json_content.pages
    )
      .map(Number)
      .sort((a, b) => a - b);

    if (
      result.status !== "success" ||
      JSON.stringify(extractedPages) !==
        JSON.stringify(expectedPages)
    ) {
      throw new Error("Invalid stored extraction response");
    }

    return true;
  }

  // 5. Record failed extraction

  async failBatch(
    batchId: string,
    error: string
  ) {
    await prisma.$transaction(async (tx) => {
      const batch = await tx.extractionBatch.findUniqueOrThrow({
        where: { id: batchId },
      });

      const updated = await tx.extractionBatch.updateMany({
        where: {
          id: batchId,
          status: "PROCESSING",
        },
        data: {
          status: "FAILED",
          error,
        },
      });

      if (updated.count === 0) {
        return;
      }

      await tx.documentPage.updateMany({
        where: {
          documentId: batch.documentId,
          pageNumber: {
            gte: batch.startPage,
            lte: batch.endPage,
          },
          extractionStatus: "EXTRACTING",
        },
        data: {
          extractionStatus: "FAILED",
          extractionError: error,
        },
      });
    });
  }

  // 6. Get overall extraction progress

  async getProgress(documentId: string) {
    const [
      totalBatches,
      completedBatches,
      failedBatches,
      totalPages,
      extractedPages,
    ] = await prisma.$transaction([
      prisma.extractionBatch.count({
        where: { documentId },
      }),

      prisma.extractionBatch.count({
        where: {
          documentId,
          status: "COMPLETE",
        },
      }),

      prisma.extractionBatch.count({
        where: {
          documentId,
          status: "FAILED",
        },
      }),

      prisma.documentPage.count({
        where: { documentId },
      }),

      prisma.documentPage.count({
        where: {
          documentId,
          extractionStatus: "EXTRACTED",
        },
      }),
    ]);

    return {
      totalBatches,
      completedBatches,
      failedBatches,
      totalPages,
      extractedPages,

      complete:
        totalBatches > 0 &&
        completedBatches === totalBatches &&
        extractedPages === totalPages,
    };
  }
}
