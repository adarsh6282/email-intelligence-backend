import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { prisma } from "../config/database";
import { doclingConfig } from "../config/docling";

import { PdfSourceService } from "./pdf-source.service";
import { DoclingHttpError, DoclingService } from "./docling.service";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

const maxVisualAttempts = 2;
const rateLimitError = new DoclingHttpError(429).message;
const graniteRetryPrefix = "Granite initialization retry: ";

function canRetryGraniteInitialization(error: string | null, confirmedFromLogs: boolean) {
  if (!error || error.startsWith(graniteRetryPrefix)) return false;
  const missingTriton = /no module named\s+['"]triton['"]|\b(?:requires?|install)\s+triton\b/i.test(error) ||
    /\btriton\b[^.\n]{0,60}\b(?:missing|unavailable|not installed|not available)\b/i.test(error);
  const legacyError = error === "Docling HTTP error: 500" || error === "Docling extraction failed: failure";
  return missingTriton || (confirmedFromLogs && legacyError);
}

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
    options: { requirePictures?: boolean; graniteRetry?: { confirmedFromLogs: boolean } } = {}
  ) {
    signal?.throwIfAborted();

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

    const where = { pageId_inputKey: { pageId: page.id, inputKey } };
    const visual = options.graniteRetry
      ? await prisma.pageVisualExtraction.findUnique({ where })
      : await prisma.pageVisualExtraction.upsert({
        where,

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

    if (!visual) return { pageNumber, status: "SKIPPED", reason: "No previous failure for these visual extraction inputs" };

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

    // Both callers hold the document lease, so a PROCESSING row belongs to an interrupted run.
    const recoveringGranite = visual.error?.startsWith(graniteRetryPrefix);
    if (visual.status === "PROCESSING" && (!options.graniteRetry || recoveringGranite)) {
      const error = (recoveringGranite ? graniteRetryPrefix : "") + "Interrupted visual extraction";
      await this.failAttempt(visual.id, visual.attempts, error);
      signal?.throwIfAborted();
      return { visualId: visual.id, pageNumber, status: "FAILED", attempts: visual.attempts, error };
    }

    // Retry only an explicit rate-limit response. A disconnected client cannot confirm
    // that Docling stopped a conversion after a timeout, transport error, or cancellation.
    let attempts = visual.attempts;
    let failure = visual.error;
    if (options.graniteRetry && (visual.status !== "FAILED" || visual.modelPreset !== "granite_vision_v3_3" ||
        !canRetryGraniteInitialization(failure, options.graniteRetry.confirmedFromLogs))) {
      return { pageNumber, status: "SKIPPED", reason: "No eligible Granite initialization failure or retry already used" };
    }
    const manualRetry = Boolean(options.graniteRetry);
    const maxAttempts = manualRetry ? attempts + 1 : maxVisualAttempts;
    let shouldAttempt = manualRetry || visual.status === "PENDING" || failure === rateLimitError;
    while (attempts < maxAttempts && shouldAttempt) {
      signal?.throwIfAborted();
      const claimed = await prisma.pageVisualExtraction.updateMany({
        where: { id: visual.id, status: { in: ["PENDING", "FAILED"] }, attempts, error: failure },
        data: { status: "PROCESSING", attempts: { increment: 1 },
          ...(manualRetry && { error: graniteRetryPrefix + failure }) },
      });
      if (claimed.count !== 1) throw new Error("Visual extraction unavailable");
      attempts++;

      let result: Awaited<ReturnType<DoclingService["extractPdf"]>>;
      let pictures: ChartPicture[];
      try {
        result = await this.doclingService.extractPdf(pdf.bytes, pdf.filename || "document.pdf", pageNumber, pageNumber,
          { enableCharts: true, signal });
        signal?.throwIfAborted();
        pictures = result.document.json_content.pictures as ChartPicture[];
        if (options.requirePictures && !pictures.length) {
          throw new Error(`No visual objects were returned for physical page ${pageNumber}`);
        }
      } catch (error) {
        const retryable = !manualRetry && error instanceof DoclingHttpError && error.status === 429;
        const detail = signal?.aborted ? "Visual extraction cancelled" : retryable ? rateLimitError
          : error instanceof Error ? error.message : String(error);
        failure = manualRetry ? graniteRetryPrefix + detail : detail;
        await this.failAttempt(visual.id, attempts, failure);
        signal?.throwIfAborted();
        shouldAttempt = retryable;
        if (shouldAttempt && attempts < maxAttempts) await delay(1000, undefined, { signal });
        continue;
      }

      const charts = pictures.filter(picture => {
        const data =
          picture.meta?.tabular_chart?.chart_data;

        return (
          data &&
          Array.isArray(data.table_cells) &&
          data.table_cells.length > 0
        );
      });

      const rawJson = JSON.stringify(result);
      const rawSha256 = hash(rawJson);

      const updated =
        await prisma.pageVisualExtraction.updateMany({
          where: {
            id: visual.id,
            status: "PROCESSING",
            attempts,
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

        charts: charts.map(picture => ({
          sourceReference: picture.self_ref,

          classification:
            picture.meta?.classification,

          provenance: picture.prov,

          data:
            picture.meta?.tabular_chart?.chart_data,
        })),
      };
    }

    signal?.throwIfAborted();
    return { visualId: visual.id, pageNumber, status: "FAILED", attempts, error: failure };
  }

  private async failAttempt(id: string, attempts: number, error: string) {
    const saved = await prisma.pageVisualExtraction.updateMany({
      where: { id, status: "PROCESSING", attempts },
      data: { status: "FAILED", needsReview: true, error },
    });
    if (saved.count !== 1) throw new Error("Visual failure could not be persisted");
  }
}
