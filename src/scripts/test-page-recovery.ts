import { prisma } from "../config/database";

import { PageRecoveryService } from "../services/page-recovery.service";

import { PdfSourceService } from "../services/pdf-source.service";

import { PageRenderService } from "../services/page-render.service";

import { ImagePreprocessingService } from "../services/image-preprocessing.service";

import { DoclingService } from "../services/docling.service";

import type {
  ImageRotation,
} from "../types/image-preprocessing.types";

const testRecovery = async () => {

  const emailId = process.argv[2];

  const pageNumber = Number(process.argv[3]);

  const rotation = Number(
    process.argv[4] ?? 0
  ) as ImageRotation;

  const diagnostic =
    process.argv.includes("--diagnostic");

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const recoveryService = new PageRecoveryService(
    new PdfSourceService(),
    new PageRenderService(),
    new ImagePreprocessingService(),
    new DoclingService()
  );

  const result = await recoveryService.recoverPage(
    emailId,
    pageNumber,
    rotation,
    diagnostic
  );

  console.log("Recovery result:", result);
};

testRecovery()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });