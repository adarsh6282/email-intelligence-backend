import { createHash } from "node:crypto";

import { prisma } from "../config/database";
import { doclingConfig } from "../config/docling";

import { PdfSourceService } from "./pdf-source.service";
import { PageRenderService } from "./page-render.service";
import { ImagePreprocessingService } from "./image-preprocessing.service";
import { DoclingService } from "./docling.service";

import { imageToPdf } from "../utils/image-to-pdf";

import type {
  ImageRotation,
} from "../types/image-preprocessing.types";

const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export class PageRecoveryService {

  constructor(
    private readonly pdfSourceService: PdfSourceService,
    private readonly pageRenderService: PageRenderService,
    private readonly preprocessingService: ImagePreprocessingService,
    private readonly doclingService: DoclingService
  ) {}

  async recoverPage(
    emailId: string,
    pageNumber: number,
    rotation: ImageRotation = 0,
    diagnostic = false,
    signal?: AbortSignal
  ) {

    if (
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1 ||
      ![0, 90, 180, 270].includes(rotation)
    ) {
      throw new Error("Invalid recovery input");
    }

    // 1. Retrieve original verified PDF

    const pdf = await this.pdfSourceService.getPdf(emailId);

    // 2. Retrieve the original physical page

    const document = await prisma.document.findUniqueOrThrow({
      where: {
        attachmentId: pdf.attachmentId,
      },
    });

    const page = await prisma.documentPage.findUniqueOrThrow({
      where: {
        documentId_pageNumber: {
          documentId: document.id,
          pageNumber,
        },
      },
      include: {
        extractionBatch: true,
      },
    });

    if (
      document.sourceSha256 !== pdf.sha256 ||
      page.extractionStatus !== "EXTRACTED" ||
      page.extractionBatch?.status !== "COMPLETE" ||
      !page.extractionBatch.rawSha256
    ) {
      throw new Error("Primary extraction is not complete");
    }

    // 3. Check quality report

    const report = page.qualityReport as {
      reasons?: string[];
    } | null;

    const reasons = report?.reasons ?? [];

    const requiresOCRRetry = reasons.some(
      (reason) =>
        [
          "NO_EXTRACTED_CONTENT",
          "LOW_TEXT_CONTENT",
          "ROTATED_PAGE_REVIEW",
        ].includes(reason)
    );

    if (!diagnostic && !requiresOCRRetry) {
      return {
        pageNumber,
        status: "SKIPPED",
        reason: "No OCR recovery reason detected",
      };
    }

    // 4. Render original PDF page

    const rendered =
      await this.pageRenderService.renderPage(
        pdf.bytes,
        pageNumber
      );

    // 5. Preprocess the page

    const processed =
      await this.preprocessingService.preprocess(
        rendered,
        {
          rotation,
          grayscale: false,
          enhanceContrast: true,
          reduceNoise: false,
        }
      );

    // 6. Prepare provenance information

    const metadata = {
      version: "recovery-v1",

      sourceSha256: pdf.sha256,

      primaryExtractionHash:
        page.extractionBatch.rawSha256,

      physicalPageNumber: pageNumber,

      temporaryPageNumber: 1,

      originalImageHash: rendered.sha256,

      dpi: rendered.dpi,

      rotation,

      width: processed.width,
      height: processed.height,

      crop: { ...processed.crop },

      viewportTransform:
        processed.viewportTransform,

      operations: processed.operations,

      ocrPreset: doclingConfig.ocrPreset,

      tablePreset: doclingConfig.tablePreset,

      temporaryPdfWidth:
        (processed.width * 72) / rendered.dpi,

      temporaryPdfHeight:
        (processed.height * 72) / rendered.dpi,
    };

    const variantKey = hash(
      JSON.stringify({
        ...metadata,
        processedSha256: processed.processedSha256,
      })
    );

    // 7. Create or reuse recovery record

    const recovery = await prisma.pageRecovery.upsert({
      where: {
        pageId_variantKey: {
          pageId: page.id,
          variantKey,
        },
      },

      update: {},

      create: {
        pageId: page.id,
        variantKey,
        rotation,

        imageSha256: processed.processedSha256,

        imageBytes: Uint8Array.from(processed.bytes),

        metadata,
      },
    });

    if (
      recovery.imageSha256 !== processed.processedSha256 ||
      hash(recovery.imageBytes) !== recovery.imageSha256
    ) {
      throw new Error("Recovery image integrity failed");
    }

    if (recovery.status === "COMPLETE") {

      if (
        !recovery.rawJson ||
        hash(recovery.rawJson) !== recovery.rawSha256
      ) {
        throw new Error("Stored recovery integrity failed");
      }

      return {
        recoveryId: recovery.id,
        pageNumber,
        status: "ALREADY_COMPLETE",
      };
    }

    // 8. Claim recovery attempt

    const claimed = await prisma.pageRecovery.updateMany({
      where: {
        id: recovery.id,
        status: {
          in: ["PENDING", "FAILED"],
        },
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
      throw new Error("Recovery is already processing");
    }

    try {

      // 9. Wrap processed image into temporary PDF

      const temporaryPdf = await imageToPdf(
        processed.bytes,
        rendered.dpi
      );

      // 10. Perform OCR again

      const result =
        await this.doclingService.extractPdf(
          temporaryPdf,
          `recovery-page-${pageNumber}.pdf`,
          1,
          1, { signal }
        );

      const rawJson = JSON.stringify(result);

      const rawSha256 = hash(rawJson);

      // 11. Persist alternative extraction

      const updated = await prisma.pageRecovery.updateMany({
        where: {
          id: recovery.id,
          status: "PROCESSING",
        },

        data: {
          status: "COMPLETE",
          rawJson,
          rawSha256,
          error: null,
        },
      });

      if (updated.count !== 1) {
        throw new Error("Recovery persistence failed");
      }

      // 12. Verify committed data

      const stored = await prisma.pageRecovery.findUniqueOrThrow({
        where: {
          id: recovery.id,
        },
      });

      if (
        stored.status !== "COMPLETE" ||
        !stored.rawJson ||
        stored.rawSha256 !== rawSha256 ||
        hash(stored.rawJson) !== rawSha256 ||
        hash(stored.imageBytes) !== stored.imageSha256
      ) {
        throw new Error("Recovery readback failed");
      }

      return {
        recoveryId: stored.id,
        pageNumber,
        rotation,

        status: "COMPLETE",

        textBlocks:
          result.document.json_content.texts.length,

        tables:
          result.document.json_content.tables.length,

        pictures:
          result.document.json_content.pictures.length,
      };

    } catch (error) {

      await prisma.pageRecovery.updateMany({
        where: {
          id: recovery.id,
          status: "PROCESSING",
        },

        data: {
          status: "FAILED",

          error:
            error instanceof Error
              ? error.message
              : String(error),
        },
      });

      throw error;
    }
  }
}
