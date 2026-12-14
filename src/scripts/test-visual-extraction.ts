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
import { withPipelineLease } from "../services/document-pipeline.service";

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

  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  const result = await withPipelineLease(emailId, shutdown.signal, signal =>
    visualExtractionService.extractPage(emailId, pageNumber, signal));

  console.dir(result, {
    depth: null,
  });
  if (result.status === "FAILED") process.exitCode = 1;
};

testVisualExtraction()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
