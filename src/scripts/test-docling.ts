import { prisma } from "../config/database";

import { PdfSourceService } from "../services/pdf-source.service";

import { DoclingService } from "../services/docling.service";

const testDocling = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const pdfSourceService =
    new PdfSourceService();

  const doclingService =
    new DoclingService();

  // Check Docling availability

  const health =
    await doclingService.checkHealth();

  console.log("Docling health:", health);

  // Download verified PDF from S3

  const pdf =
    await pdfSourceService.getPdf(emailId);

  console.log("PDF retrieved successfully");

  console.log("Filename:", pdf.filename);

  console.log("SHA-256:", pdf.sha256);

  // Extract selected pages

  const startPage = Number(
    process.argv[3] || 1
  );

  const endPage = Number(
    process.argv[4] || 2
  );

  const result =
    await doclingService.extractPdf(
      pdf.bytes,
      pdf.filename || "document.pdf",
      startPage,
      endPage
    );

  const document =
    result.document.json_content;

  console.log({
    status: result.status,

    processingTime: result.processing_time,

    pages: Object.keys(document.pages),

    textBlocks: document.texts.length,

    tables: document.tables.length,

    pictures: document.pictures.length,
  });

  console.log(
    "First text provenance:",
    document.texts[0]?.prov
  );
};

testDocling()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });