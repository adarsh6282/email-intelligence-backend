import { createHash } from "node:crypto";

import { prisma } from "../config/database";
import { doclingConfig } from "../config/docling";

import { PdfSourceService } from "./pdf-source.service";
import { DoclingService } from "./docling.service";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

interface ChartPicture {
  self_ref?: string;

  prov?: unknown[];

  meta?: {
    classification?: unknown;

    tabular_chart?: {
      chart_data?: {
        num_rows?: number;
        num_cols?: number;
        table_cells?: unknown[];
      };
    };
  };
}

export class VisualExtractionService {
  private readonly extractionRepository =
    new ExtractionRepository();

  constructor(
    private readonly pdfSourceService: PdfSourceService,
    private readonly doclingService: DoclingService
  ) {}

  async extractPage(
    emailId: string,
    pageNumber: number,
    signal?: AbortSignal,
    requirePictures = false
  ) {

    // 1. Validate physical page number

    if (
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1
    ) {
      throw new Error("Invalid page number");
    }

    // 2. Retrieve verified PDF

    const pdf =
      await this.pdfSourceService.getPdf(emailId);

    // 3. Retrieve document information

    const document =
      await prisma.document.findUniqueOrThrow({
        where: {
          attachmentId: pdf.attachmentId,
        },
      });

    if (document.sourceSha256 !== pdf.sha256) {
      throw new Error("Document source mismatch");
    }

    const page =
      await prisma.documentPage.findUniqueOrThrow({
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
      page.extractionStatus !== "EXTRACTED" ||
      page.extractionBatch?.status !== "COMPLETE" ||
      !page.extractionBatch.rawSha256
    ) {
      throw new Error("Primary extraction is incomplete");
    }

    await this.extractionRepository.verifyBatch(
      page.extractionBatch.id
    );

    // 4. Check whether the page contains pictures

    const pictureCount =
      await prisma.sourceUnit.count({
        where: {
          batchId: page.extractionBatch.id,
          type: "PICTURE",
          pageNumbers: {
            has: pageNumber,
          },
        },
      });

    if (pictureCount === 0) {
      return {
        pageNumber,
        status: "SKIPPED",
        reason: "No picture detected in primary extraction",
      };
    }

    // 5. Generate stable input identity

    const inputKey = hash(
      JSON.stringify({
        sourceSha256: pdf.sha256,
        primarySha256: page.extractionBatch.rawSha256,
        pageNumber,
        preset: doclingConfig.chartPreset,
        ocrPreset: doclingConfig.ocrPreset,
        tablePreset: doclingConfig.tablePreset,
        revision: doclingConfig.visualRevision,
      })
    );

    // 6. Create or retrieve visual extraction record

    const visual =
      await prisma.pageVisualExtraction.upsert({
        where: {
          pageId_inputKey: {
            pageId: page.id,
            inputKey,
          },
        },

        update: {},

        create: {
          pageId: page.id,
          inputKey,

          sourceSha256: pdf.sha256,

          primarySha256:
            page.extractionBatch.rawSha256,

          modelPreset: doclingConfig.chartPreset,

          revision: doclingConfig.visualRevision,
        },
      });

    // 7. Avoid duplicate processing

    if (visual.status === "COMPLETE") {
      if (
        !visual.rawJson ||
        hash(visual.rawJson) !== visual.rawSha256
      ) {
        throw new Error(
          "Stored visual extraction integrity failed"
        );
      }

      return {
        visualId: visual.id,
        pageNumber,
        status: "ALREADY_COMPLETE",
        chartCount: visual.chartCount,
      };
    }

    // 8. Claim the extraction record

    const claimed =
      await prisma.pageVisualExtraction.updateMany({
        where: {
          id: visual.id,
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
      throw new Error("Visual extraction unavailable");
    }

    try {

      // 9. Perform chart extraction on original PDF

      const result =
        await this.doclingService.extractPdf(
          pdf.bytes,
          pdf.filename || "document.pdf",
          pageNumber,
          pageNumber,
          {
            enableCharts: true, signal,
          }
        );

      // 10. Retrieve picture metadata

      const pictures = result.document.json_content.pictures as ChartPicture[];
      if (requirePictures && (!Array.isArray(pictures) || !pictures.length)) {
        throw new Error(`No visual objects were returned for physical page ${pageNumber}`);
      }

      const charts = pictures.filter((picture:any) => {
        const data =
          picture.meta?.tabular_chart?.chart_data;

        return (
          data &&
          Array.isArray(data.table_cells) &&
          data.table_cells.length > 0
        );
      });

      // 11. Preserve raw extraction response

      const rawJson = JSON.stringify(result);
      const rawSha256 = hash(rawJson);

      const updated =
        await prisma.pageVisualExtraction.updateMany({
          where: {
            id: visual.id,
            status: "PROCESSING",
          },

          data: {
            status: "COMPLETE",

            pictureCount: pictures.length,

            chartCount: charts.length,

            rawJson,
            rawSha256,

            needsReview: true,

            error: null,
          },
        });

      if (updated.count !== 1) {
        throw new Error("Visual persistence failed");
      }

      // 12. Verify committed records

      const stored =
        await prisma.pageVisualExtraction.findUniqueOrThrow({
          where: {
            id: visual.id,
          },
        });

      if (
        stored.status !== "COMPLETE" ||
        !stored.rawJson ||
        stored.rawSha256 !== rawSha256 ||
        hash(stored.rawJson) !== rawSha256
      ) {
        throw new Error("Visual extraction readback failed");
      }

      return {
        visualId: stored.id,

        pageNumber,

        status: "COMPLETE",

        pictureCount: pictures.length,

        chartCount: charts.length,

        needsReview: true,

        charts: charts.map((picture:any) => ({
          sourceReference: picture.self_ref,

          classification:
            picture.meta?.classification,

          provenance: picture.prov,

          data:
            picture.meta?.tabular_chart?.chart_data,
        })),
      };

    } catch (error) {

      await prisma.pageVisualExtraction.updateMany({
        where: {
          id: visual.id,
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
