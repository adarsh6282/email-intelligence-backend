import { createHash } from "node:crypto";

import { prisma } from "../config/database";
import { chunkingConfig, supplementalChunkRevision } from "../config/chunking";
import { doclingConfig } from "../config/docling";
import { committedChunkRevision, inspectRecoveries } from "./supplemental-evidence";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

import type {
  ValidationIssue,
  ValidationReport,
} from "../types/validation.types";

import { FinancialV6Service } from "./financial-v6.service";
import { isDataCell } from "../utils/financial-v6-evidence";
import { financialRetrievalPolicy } from "../utils/financial-retrieval";

const VALIDATION_REVISION = "validation-v6";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

export class ValidationService {

  private readonly extractionRepository =
    new ExtractionRepository();

  async validateDocument(
    emailId: string, options: { supplemental?: boolean } = {}
  ): Promise<ValidationReport> {

    const issues: ValidationIssue[] = [];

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
    const previous = await prisma.validationRun.findFirst({
      where: { documentId: document.id, revision: VALIDATION_REVISION },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { reportJson: true, reportSha256: true },
    });
    const active = committedChunkRevision(previous, document.id, document.sourceSha256);
    const supplemental = options.supplemental || active !== chunkingConfig.revision;

    // 2. Retrieve physical pages

    const pages = await prisma.documentPage.findMany({
      where: {
        documentId: document.id,
      },

      orderBy: {
        pageNumber: "asc",
      },
    });

    const pageMap = new Map(
      pages.map((page) => [
        page.pageNumber,
        page,
      ])
    );

    if (
      document.inspectionStatus !== "COMPLETE" ||
      pages.length !== document.totalPages
    ) {
      issues.push({
        severity: "BLOCKING",

        code: "PAGE_COUNT_MISMATCH",

        message:
          "Document page inspection is incomplete",
      });
    }

    // 3. Validate individual pages

    let checkedPages = 0;

    for (
      let number = 1;
      number <= document.totalPages;
      number++
    ) {

      const page = pageMap.get(number);

      if (!page) {

        issues.push({
          severity: "BLOCKING",
          code: "MISSING_PAGE",
          message: "Physical page is missing",
          pageNumber: number,
        });

        continue;
      }

      if (
        page.extractionStatus !== "EXTRACTED" ||
        !page.extractionBatchId
      ) {

        issues.push({
          severity: "BLOCKING",
          code: "PAGE_NOT_EXTRACTED",
          message: "Page extraction is incomplete",
          pageNumber: number,
        });

        continue;
      }

      if (page.qualityStatus === "NOT_CHECKED") {

        issues.push({
          severity: "BLOCKING",
          code: "QUALITY_NOT_CHECKED",
          message: "Page quality check is missing",
          pageNumber: number,
        });

        continue;
      }

      checkedPages++;

      if (page.qualityStatus === "NEEDS_REVIEW") {

        issues.push({
          severity: "REVIEW",
          code: "PAGE_QUALITY_REVIEW",
          message: "Page has unresolved extraction issues",
          pageNumber: number,
          sourceId: page.id,
        });
      }
    }

    // 4. Validate extraction batches

    const batches = await prisma.extractionBatch.findMany({
      where: {
        documentId: document.id,
      },

      orderBy: {
        startPage: "asc",
      },
    });

    let normalizedBatches = 0;

    for (const batch of batches) {

      if (batch.status !== "COMPLETE") {

        issues.push({
          severity: "BLOCKING",
          code: "BATCH_INCOMPLETE",
          message: "Extraction batch is incomplete",
          sourceId: batch.id,
        });

        continue;
      }

      try {

        await this.extractionRepository.verifyBatch(
          batch.id
        );

      } catch {

        issues.push({
          severity: "BLOCKING",
          code: "BATCH_INTEGRITY_FAILED",
          message: "Extraction batch verification failed",
          sourceId: batch.id,
        });
      }

      if (
        !batch.normalizedAt ||
        batch.normalizationVersion !== "normalization-v1"
      ) {

        issues.push({
          severity: "BLOCKING",
          code: "NORMALIZATION_MISSING",
          message: "Batch normalization is incomplete",
          sourceId: batch.id,
        });

      } else {

        normalizedBatches++;
      }
    }

    // 5. Retrieve normalized source units

    const units = await prisma.sourceUnit.findMany({
      where: {
        batch: {
          documentId: document.id,
        },
      },
      orderBy: { id: "asc" },
    });

    const unitMap = new Map(
      units.map((unit) => [unit.id, unit])
    );

    const batchMap = new Map(
      batches.map((batch) => [batch.id, batch])
    );

    // 6. Validate source provenance

    for (const unit of units) {

      if (
        unit.pageNumbers.length === 0 ||

        unit.pageNumbers.some(
          (number) => !pageMap.has(number)
        )
      ) {

        issues.push({
          severity: "REVIEW",
          code: "SOURCE_PAGE_UNRESOLVED",
          message: "Source unit has invalid or missing page information",
          sourceId: unit.id,
        });
      }

      if (unit.needsReview) {

        issues.push({
          severity: "REVIEW",
          code: "SOURCE_UNIT_REVIEW",
          message: unit.reviewReasons.join("; "),
          sourceId: unit.id,
        });
      }
    }

    // 7. Select the financial revision using the verified manifest and stored evidence.
    const financial = await new FinancialV6Service().selectForDocument(emailId, document.id, document.sourceSha256);
    const financialCells = financial.revision
      ? [...financial.records].sort((a, b) => a.sourceUnitId.localeCompare(b.sourceUnitId))
      : [];
    if (!financial.revision) {
      issues.push({ severity: "BLOCKING", code: "FINANCIAL_V6_UNAVAILABLE", message: financial.reason });
    }
    const financialIds = new Set(financialCells.map(cell => cell.sourceUnitId));
    const dataCells = units.filter(isDataCell);
    const covered = dataCells.filter(unit => financialIds.has(unit.id)).length;
    if (financial.revision && (covered !== dataCells.length || covered !== financialCells.length)) {
      issues.push({ severity: "BLOCKING", code: "FINANCIAL_COVERAGE_MISMATCH",
        message: "Verified Financial V6 records do not cover the current primary table cells" });
    }
    const financialCoverage = { expected: dataCells.length, covered, candidates: 0, needsReview: 0, missing: 0, nonNumeric: 0 };
    for (const cell of financialCells) {
      if (cell.status === "CANDIDATE") financialCoverage.candidates++;
      if (cell.status === "NEEDS_REVIEW") financialCoverage.needsReview++;
      if (cell.status === "MISSING") financialCoverage.missing++;
      if (cell.status === "NON_NUMERIC") financialCoverage.nonNumeric++;
      if (cell.status === "NEEDS_REVIEW" || cell.status === "MISSING") {
        issues.push({ severity: "REVIEW", code: "FINANCIAL_VALUE_REVIEW",
          message: cell.reviewReasons.join("; "), sourceId: cell.sourceUnitId,
          pageNumber: cell.pageNumbers.length === 1 ? cell.pageNumbers[0] : undefined });
      }
    }

    // 9. Validate cross-page table relationships

    const continuations =
      await prisma.tableContinuation.findMany({
        where: {
          documentId: document.id,
          revision: "reconstruction-v1",
        },
        orderBy: { id: "asc" },
      });

    for (const continuation of continuations) {

      if (
        continuation.status === "PENDING_REVIEW"
      ) {

        issues.push({
          severity: "REVIEW",
          code: "UNCONFIRMED_TABLE_CONTINUATION",
          message: "Table continuation is not verified",
          sourceId: continuation.id,
          pageNumber: continuation.nextPage,
        });
      }
    }

    // 10. Validate visual extraction coverage

    const visuals =
      await prisma.pageVisualExtraction.findMany({
        where: {
          ...(supplemental ? { modelPreset: doclingConfig.chartPreset, revision: doclingConfig.visualRevision } : {}),
          page: {
            documentId: document.id,
          },
        },

        select: {
          id: true,
          pageId: true,
          sourceSha256: true,
          primarySha256: true,
          status: true,
          rawJson: true,
          rawSha256: true,
          needsReview: true,
          chartCount: true,
        },
        orderBy: { id: "asc" },
      });

    const verifiedVisualPageIds = new Set<string>();
    const failedVisualPageIds = new Map<string, string>();
    const visualIdentity: [string, string][] = [];

    for (const visual of visuals) {

      if (visual.status !== "COMPLETE") {
        if (visual.status === "FAILED") failedVisualPageIds.set(visual.pageId, visual.id);
        continue;
      }

      const page = pages.find(
        (item) => item.id === visual.pageId
      );

      const batch = page?.extractionBatchId
        ? batchMap.get(page.extractionBatchId)
        : undefined;

      if (
        !visual.rawJson ||
        hash(visual.rawJson) !== visual.rawSha256 ||
        visual.sourceSha256 !== document.sourceSha256 ||
        !batch ||
        visual.primarySha256 !== batch.rawSha256
      ) {

        issues.push({
          severity: "BLOCKING",
          code: "VISUAL_INTEGRITY_FAILED",
          message: "Visual extraction integrity check failed",
          sourceId: visual.id,
        });

        continue;
      }

      verifiedVisualPageIds.add(
        visual.pageId
      );
      visualIdentity.push([visual.id, visual.rawSha256!]);

      if (visual.needsReview) {

        issues.push({
          severity: "REVIEW",
          code: "VISUAL_CONTENT_REVIEW",
          message: "Extracted visual content requires verification",
          sourceId: visual.id,
        });
      }
    }

    const picturePages = new Set(
      units
        .filter((unit) => unit.type === "PICTURE")
        .flatMap((unit) => unit.pageNumbers)
    );

    for (const pageNumber of picturePages) {

      const page = pageMap.get(pageNumber);

      if (
        !page ||
        !verifiedVisualPageIds.has(page.id)
      ) {

        const failedVisualId = page && failedVisualPageIds.get(page.id);
        issues.push({
          severity: "REVIEW",
          code: "VISUAL_EXTRACTION_MISSING",
          message: failedVisualId ? "Visual extraction failed for a detected picture" : "Detected picture has no completed visual extraction",
          pageNumber,
          ...(failedVisualId && { sourceId: failedVisualId }),
        });
      }
    }

    // 11. Validate email thread

    const email =
      await prisma.email.findUniqueOrThrow({
        where: {
          id: emailId,
        },
      });

    const segments =
      await prisma.emailThreadSegment.findMany({
        where: {
          emailId,
          revision: "thread-v1",
        },

        orderBy: {
          ordinal: "asc",
        },
      });

    const body = email.bodyText;

    if (
      !body ||
      segments.length === 0
    ) {

      issues.push({
        severity: "BLOCKING",
        code: "EMAIL_THREAD_MISSING",
        message: "Email thread extraction is incomplete",
      });

    } else {

      let expectedOffset = 0;

      const sourceHash = hash(body);

      for (const segment of segments) {

        if (
          segment.sourceSha256 !== sourceHash ||

          segment.sourceStart !== expectedOffset ||

          body.slice(
            segment.sourceStart,
            segment.sourceEnd
          ) !== segment.rawText
        ) {

          issues.push({
            severity: "BLOCKING",
            code: "EMAIL_SEGMENT_MISMATCH",
            message: "Email segment does not match original email text",
            sourceId: segment.id,
          });
        }

        expectedOffset = segment.sourceEnd;

        if (segment.needsReview) {

          issues.push({
            severity: "REVIEW",
            code: "EMAIL_ATTRIBUTION_REVIEW",
            message: segment.reviewReasons.join("; "),
            sourceId: segment.id,
          });
        }
      }

      if (expectedOffset !== body.length) {

        issues.push({
          severity: "BLOCKING",
          code: "EMAIL_COVERAGE_INCOMPLETE",
          message: "Original email text is not fully represented",
        });
      }
    }

    let supplementalFields: Pick<ValidationReport, "chunkRevision" | "recoveryEvidence"> = {};
    if (supplemental) {
      const recovery = await inspectRecoveries(document.id, document.sourceSha256);
      const revision = supplementalChunkRevision(hash(JSON.stringify({ visuals: visualIdentity, recoveries: recovery.accepted })));
      if (!options.supplemental && active !== revision) throw new Error("Supplemental evidence changed before retrieval activation");
      supplementalFields = { chunkRevision: revision, recoveryEvidence: recovery.accepted };
      for (const entry of recovery.accepted) issues.push({ severity: "REVIEW", code: "OCR_RECOVERY_REVIEW",
        message: "Recovered OCR text is supplementary and requires review", pageNumber: entry.page, sourceId: entry.id });
      for (const entry of recovery.rejected) issues.push({ severity: "REVIEW", code: "OCR_RECOVERY_NOT_ACCEPTED",
        message: "Recovery did not meet source integrity and text coverage checks", pageNumber: entry.page, sourceId: entry.id });
    }

    // 12. Generate validation result

    const blockingCount = issues.filter(
      (issue) => issue.severity === "BLOCKING"
    ).length;

    const reviewCount = issues.filter(
      (issue) => issue.severity === "REVIEW"
    ).length;

    const status =
      blockingCount > 0
        ? "BLOCKED"
        : reviewCount > 0
          ? "REVIEW_REQUIRED"
          : "CHECKS_PASSED";
    const policy = financialRetrievalPolicy(unitMap, new Set(pages
      .filter(page => page.qualityStatus === "CHECKS_PASSED").map(page => page.pageNumber)), continuations);
    const normalizedMonetaryCandidates = blockingCount === 0
      ? financialCells.filter(cell => policy(cell).normalizedMonetaryCandidate !== null).length : 0;

    return {
      ...supplementalFields,
      documentId: document.id,

      sourceSha256: document.sourceSha256,

      revision: VALIDATION_REVISION,

      status,

      totalPages: document.totalPages,
      checkedPages,

      totalBatches: batches.length,
      normalizedBatches,

      financialCells: financialCells.length,
      financialRevision: financial.revision,
      financialManifestHash: financial.revision ? financial.manifestHash : null,
      financialRevisionHash: financial.revision ? financial.documentFinancialHash : null,
      financialCoverage,
      retrievalEligible: blockingCount === 0,
      financialCalculation: {
        normalizedMonetaryCandidates,
        restrictedRecords: financialCoverage.expected - normalizedMonetaryCandidates,
        verifiedCalculationInputs: 0,
      },

      threadSegments: segments.length,

      blockingCount,
      reviewCount,

      issues,
    };
  }
}
