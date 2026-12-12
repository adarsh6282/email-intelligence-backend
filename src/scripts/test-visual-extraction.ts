import { prisma } from "../config/database";

import {
  VisualExtractionService,
} from "../services/visual-extraction.service";

import {
  PdfSourceService,
} from "../services/pdf-source.service";

import {
  DoclingService,
} from "../services/docling.service";

const testVisualExtraction = async () => {
  const emailId = process.argv[2];

  const pageNumber = Number(
    process.argv[3]
  );

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const visualExtractionService =
    new VisualExtractionService(
      new PdfSourceService(),
      new DoclingService()
    );

  const result =
    await visualExtractionService.extractPage(
      emailId,
      pageNumber
    );

  console.dir(result, {
    depth: null,
  });
};

testVisualExtraction()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });