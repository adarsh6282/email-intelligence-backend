import { createHash } from "node:crypto";
import Decimal from "decimal.js";

import { prisma } from "../config/database";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

import type {
  ValidationIssue,
  ValidationReport,
} from "../types/validation.types";

const PreciseDecimal = Decimal.clone({
  precision: 100,
});

export const VALIDATION_REVISION = "validation-v1";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

export class ValidationService {

  private readonly extractionRepository =
    new ExtractionRepository();

  async validateDocument(
    emailId: string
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

    // 7. Retrieve financial records

    const financialCells =
      await prisma.financialCell.findMany({
        where: {
          revision: "financial-v1",

          sourceUnit: {
            batch: {
              documentId: document.id,
            },
          },
        },
      });

    const financialSourceIds = new Set(
      financialCells.map(
        (cell) => cell.sourceUnitId
      )
    );

    // Confirm every non-header cell has been processed

    for (const unit of units) {

      if (
        unit.type === "TABLE_CELL" &&
        !unit.isColumnHeader &&
        !unit.isRowHeader &&
        !financialSourceIds.has(unit.id)
      ) {

        issues.push({
          severity: "BLOCKING",
          code: "FINANCIAL_RECORD_MISSING",
          message: "Table data cell has not been processed",
          sourceId: unit.id,
        });
      }
    }

    // 8. Validate financial records

    for (const cell of financialCells) {

      const source = unitMap.get(
        cell.sourceUnitId
      );

      const batch = source
        ? batchMap.get(source.batchId)
        : undefined;

      if (
        !source ||
        source.type !== "TABLE_CELL" ||
        !batch ||
        cell.extractionHash !== batch.rawSha256 ||
        cell.rawValue !== (source.rawText ?? "")
      ) {

        issues.push({
          severity: "BLOCKING",
          code: "FINANCIAL_SOURCE_MISMATCH",
          message: "Financial record does not match its original source",
          sourceId: cell.id,
        });

        continue;
      }

      // Validate associated header references

      for (const headerId of cell.headerUnitIds) {

        const header = unitMap.get(headerId);

        if (
          !header ||
          header.type !== "TABLE_CELL" ||
          header.batchId !== source.batchId ||
          header.parentSourceKey !== source.parentSourceKey ||
          (!header.isRowHeader && !header.isColumnHeader)
        ) {

          issues.push({
            severity: "BLOCKING",
            code: "INVALID_HEADER_REFERENCE",
            message: "Financial header association is invalid",
            sourceId: cell.id,
          });
        }
      }

      // Validate numerical scaling

      if (cell.scaledValue !== null) {

        try {

          if (
            cell.numericValue === null ||
            cell.scale === null ||
            cell.isPercentage
          ) {
            throw new Error("Invalid scaling context");
          }

          const expected = new PreciseDecimal(
            cell.numericValue
          ).times(cell.scale);

          const actual = new PreciseDecimal(
            cell.scaledValue
          );

          if (
            !expected.isFinite() ||
            !actual.isFinite() ||
            !expected.equals(actual)
          ) {
            throw new Error("Scaling mismatch");
          }

        } catch {

          issues.push({
            severity: "BLOCKING",
            code: "FINANCIAL_SCALING_FAILED",
            message: "Financial numeric conversion is inconsistent",
            sourceId: cell.id,
          });
        }
      }

      if (
        cell.status === "NEEDS_REVIEW" ||
        cell.status === "MISSING"
      ) {

        issues.push({
          severity: "REVIEW",
          code: "FINANCIAL_VALUE_REVIEW",
          message: cell.reviewReasons.join("; "),
          sourceId: cell.id,
        });
      }
    }

    // 9. Validate cross-page table relationships

    const continuations =
      await prisma.tableContinuation.findMany({
        where: {
          documentId: document.id,
          revision: "reconstruction-v1",
        },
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
      });

    const verifiedVisualPageIds = new Set<string>();

    for (const visual of visuals) {

      if (visual.status !== "COMPLETE") {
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

        issues.push({
          severity: "REVIEW",
          code: "VISUAL_EXTRACTION_MISSING",
          message: "Detected picture has no completed visual extraction",
          pageNumber,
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

    return {
      documentId: document.id,

      sourceSha256: document.sourceSha256,

      revision: VALIDATION_REVISION,

      status,

      totalPages: document.totalPages,
      checkedPages,

      totalBatches: batches.length,
      normalizedBatches,

      financialCells: financialCells.length,

      threadSegments: segments.length,

      blockingCount,
      reviewCount,

      issues,
    };
  }
}