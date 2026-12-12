import { prisma } from "../config/database";
import { PdfSourceService } from "../services/pdf-source.service";
import { PdfService } from "../services/pdf.service";

const testPdf = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const pdfSourceService = new PdfSourceService();

  const pdfService = new PdfService();

  const pdf = await pdfSourceService.getPdf(emailId);

  console.log("Filename:", pdf.filename);
  console.log("SHA-256:", pdf.sha256);
  console.log("Byte length:", pdf.byteLength);
  console.log("S3 integrity verification successful");

  const result = await pdfService.inspectPdf(pdf.bytes);

  console.log({
    totalPages: result.totalPages,
    enumeratedPages: result.enumeratedPages,
    successfulPages: result.successfulPages,
    failedPages: result.failedPages,
    pagesRequiringOCR: result.pagesRequiringOCR,
  });

  console.log("First page:", result.pages[0]);

  console.log(
    "Last page:",
    result.pages[result.pages.length - 1]
  );

  if (result.failedPages > 0) {
    process.exitCode = 1;
  }
};

testPdf()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });