import { doclingConfig } from "../config/docling";

import { PdfSourceService } from "./pdf-source.service";

import { DoclingService } from "./docling.service";

import {
  ExtractionRepository,
} from "../repositories/extraction.repository";

export class ExtractionService {
  constructor(
    private readonly pdfSourceService: PdfSourceService,

    private readonly doclingService: DoclingService,

    private readonly extractionRepository:
      ExtractionRepository
  ) {}

  async extractDocument(
    emailId: string,
    maxBatches?: number,
    signal?: AbortSignal
  ) {
    if (
      maxBatches !== undefined &&
      (
        !Number.isSafeInteger(maxBatches) ||
        maxBatches <= 0
      )
    ) {
      throw new Error("Invalid batch limit");
    }

    // 1. Check Docling

    await this.doclingService.checkHealth();

    // 2. Download verified PDF only once

    const pdf =
      await this.pdfSourceService.getPdf(emailId);

    console.log("PDF retrieved:", pdf.filename);

    // 3. Prepare batches

    const plan =
      await this.extractionRepository.prepareBatches(
        pdf.attachmentId,
        pdf.sha256,
        doclingConfig.batchSize
      );

    console.log("Total pages:", plan.totalPages);

    console.log(
      "Total batches:",
      plan.batches.length
    );

    let processedBatches = 0;

    // 4. Process batches sequentially

    for (const batch of plan.batches) {
      signal?.throwIfAborted();
      // Verify and skip completed batches

      if (batch.status === "COMPLETE") {
        await this.extractionRepository.verifyBatch(
          batch.id
        );

        console.log(
          `Skipping completed pages ${batch.startPage}-${batch.endPage}`
        );

        continue;
      }

      if (
        maxBatches !== undefined &&
        processedBatches >= maxBatches
      ) {
        break;
      }

      // Claim batch

      await this.extractionRepository.claimBatch(
        batch.id
      );

      try {
        console.log(
          `Processing pages ${batch.startPage}-${batch.endPage}`
        );

        // 5. Perform OCR

        const result =
          await this.doclingService.extractPdf(
            pdf.bytes,

            pdf.filename || "document.pdf",

            batch.startPage,

            batch.endPage, { signal }
          );

        // 6. Persist extraction result

        await this.extractionRepository.completeBatch(
          batch.id,
          result
        );

        processedBatches++;

        console.log(
          `Saved pages ${batch.startPage}-${batch.endPage}`
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : String(error);

        await this.extractionRepository.failBatch(
          batch.id,
          message
        );

        console.error(
          `Batch ${batch.startPage}-${batch.endPage} failed`
        );

        throw error;
      }
    }

    // 7. Return progress from database

    const progress =
      await this.extractionRepository.getProgress(
        plan.documentId
      );

    return {
      documentId: plan.documentId,
      ...progress,
    };
  }
}
