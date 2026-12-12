import { PdfSourceService } from "./pdf-source.service";
import { PdfService } from "./pdf.service";
import { DocumentRepository } from "../repositories/document.repository";

export class DocumentService {
  constructor(
    private readonly pdfSourceService: PdfSourceService,
    private readonly pdfService: PdfService,
    private readonly documentRepository: DocumentRepository
  ) {}

  async inspectDocument(emailId: string) {
    // 1. Download verified PDF from S3
    const pdf = await this.pdfSourceService.getPdf(emailId);

    console.log("PDF retrieved:", pdf.filename);

    // 2. Inspect all pages
    const inspection =
      await this.pdfService.inspectPdf(pdf.bytes);

    // 3. Persist document and page information
    const document =
      await this.documentRepository.saveDocument({
        attachmentId: pdf.attachmentId,
        filename: pdf.filename,
        sha256: pdf.sha256,
        totalPages: inspection.totalPages,
        pages: inspection.pages,
      });

    // 4. Calculate results from committed records
    return {
      documentId: document.id,
      filename: document.filename,
      totalPages: document.totalPages,
      persistedPages: document.pages.length,

      failedPages: document.pages.filter(
        (page) => page.inspectionStatus === "FAILED"
      ).length,

      pagesRequiringOCR: document.pages.filter(
        (page) => page.requiresOCR === true
      ).length,

      inspectionStatus: document.inspectionStatus,
    };
  }
}