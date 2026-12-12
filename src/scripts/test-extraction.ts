import { prisma } from "../config/database";
import { ExtractionRepository } from "../repositories/extraction.repository";
import { ExtractionService } from "../services/extraction.service";
import { PdfSourceService } from "../services/pdf-source.service";
import { DoclingService } from "../services/docling.service";

const testExtraction = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const maxBatches = process.argv[3]
    ? Number(process.argv[3])
    : undefined;

  const extractionService = new ExtractionService(
    new PdfSourceService(),
    new DoclingService(),
    new ExtractionRepository()
  );

  const result = await extractionService.extractDocument(
    emailId,
    maxBatches
  );

  console.log("Extraction result:", result);

  if (maxBatches === undefined && !result.complete) {
    process.exitCode = 1;
  }
};

testExtraction()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });