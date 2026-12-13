import { prisma } from "../config/database";
import { ExtractionRepository } from "../repositories/extraction.repository";

export class ExtractionQualityService {
  private readonly extractionRepository =
    new ExtractionRepository();

  async assessDocument(emailId: string) {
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

    // 1. Retrieve completed and normalized batches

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
        startPage: true,
        endPage: true,
      },

      orderBy: {
        startPage: "asc",
      },
    });

    if (batches.length === 0) {
      throw new Error("No normalized batches available");
    }

    let checkedPages = 0;
    let passedPages = 0;
    let reviewPages = 0;

    // 2. Inspect each completed batch

    for (const batch of batches) {
      await this.extractionRepository.verifyBatch(batch.id);

      const pages = await prisma.documentPage.findMany({
        where: {
          documentId: document.id,
          extractionBatchId: batch.id,
          extractionStatus: "EXTRACTED",
        },

        orderBy: {
          pageNumber: "asc",
        },
      });

      const units = await prisma.sourceUnit.findMany({
        where: {
          batchId: batch.id,
        },

        select: {
          sourceKey: true,
          type: true,
          pageNumbers: true,
          rawText: true,
          needsReview: true,
          reviewReasons: true,
        },
      });

      // Detect source units with missing page information

      const unmappedUnits = units.filter(
        (unit) => unit.pageNumbers.length === 0
      );

      // 3. Assess individual physical pages

      for (const page of pages) {
        const pageUnits = units.filter((unit) =>
          unit.pageNumbers.includes(page.pageNumber)
        );

        const textUnits = pageUnits.filter(
          (unit) =>
            unit.type === "TEXT" ||
            unit.type === "TABLE_CELL"
        );

        const tables = pageUnits.filter(
          (unit) => unit.type === "TABLE"
        );

        const pictures = pageUnits.filter(
          (unit) => unit.type === "PICTURE"
        );

        const textLength = textUnits.reduce(
          (total, unit) =>
            total + (unit.rawText?.trim().length ?? 0),
          0
        );

        const reasons = new Set<string>();

        // Check 1: Missing extracted content

        if (pageUnits.length === 0) {
          reasons.add("NO_EXTRACTED_CONTENT");
        }

        // Check 2: Very little recognized text

        if (textLength < 30) {
          reasons.add("LOW_TEXT_CONTENT");
        }

        // Check 3: PDF metadata rotation

        if (page.rotation !== null && page.rotation !== 0) {
          reasons.add("ROTATED_PAGE_REVIEW");
        }

        // Check 4: Visual content requiring inspection

        if (pictures.length > 0) {
          reasons.add("VISUAL_CONTENT_REVIEW");
        }

        // Check 5: Existing normalization issues

        for (const unit of pageUnits) {
          if (unit.needsReview) {
            for (const reason of unit.reviewReasons) {
              reasons.add(reason);
            }
          }
        }

        // Check 6: Missing provenance within batch

        if (unmappedUnits.length > 0) {
          reasons.add("UNMAPPED_SOURCE_UNITS_IN_BATCH");
        }

        const qualityStatus =
          reasons.size > 0
            ? "NEEDS_REVIEW"
            : "CHECKS_PASSED";

        const report = {
          version: "quality-v1",

          sourceSha256: document.sourceSha256,
          extractionHash: batch.rawSha256,

          pageNumber: page.pageNumber,
          rotation: page.rotation,

          totalUnits: pageUnits.length,
          textLength,

          tables: tables.length,
          pictures: pictures.length,

          unmappedUnits: unmappedUnits.length,

          reasons: [...reasons],
        };

        if (page.qualityCheckedAt) {
          const stored = page.qualityReport as typeof report | null;
          if (!stored || stored.version !== report.version || stored.sourceSha256 !== report.sourceSha256 ||
              stored.extractionHash !== report.extractionHash || stored.pageNumber !== report.pageNumber ||
              page.qualityStatus !== qualityStatus ||
              JSON.stringify([...stored.reasons].sort()) !== JSON.stringify([...report.reasons].sort())) {
            throw new Error("Committed page quality checkpoint conflicts with primary extraction");
          }
          checkedPages++;
          if (qualityStatus === "CHECKS_PASSED") passedPages++;
          else reviewPages++;
          continue;
        }

        // 4. Save quality assessment

        await prisma.documentPage.update({
          where: {
            id: page.id,
          },

          data: {
            qualityStatus,
            qualityReport: report,
            qualityCheckedAt: new Date(),
          },
        });

        checkedPages++;

        if (qualityStatus === "CHECKS_PASSED") {
          passedPages++;
        } else {
          reviewPages++;
        }

        console.log({
          page: page.pageNumber,
          status: qualityStatus,
          reasons: [...reasons],
        });
      }
    }

    return {
      documentId: document.id,
      totalPages: document.totalPages,

      checkedPages,
      passedPages,
      reviewPages,

      uncheckedPages:
        document.totalPages - checkedPages,
    };
  }
}
