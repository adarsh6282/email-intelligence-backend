import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { prisma } from "../config/database";

import { PdfSourceService } from "../services/pdf-source.service";

import { PageRenderService } from "../services/page-render.service";

import {
  ImagePreprocessingService,
} from "../services/image-preprocessing.service";

import type {
  ImageRotation,
} from "../types/image-preprocessing.types";

const testPreprocessing = async () => {
  const emailId = process.argv[2];

  const pageNumber = Number(
    process.argv[3] || 1
  );

  const rotation = Number(
    process.argv[4] || 0
  ) as ImageRotation;

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const pdfSourceService =
    new PdfSourceService();

  const pageRenderService =
    new PageRenderService();

  const preprocessingService =
    new ImagePreprocessingService();

  // Retrieve verified original PDF

  const pdf =
    await pdfSourceService.getPdf(emailId);

  // Render original physical page

  const rendered =
    await pageRenderService.renderPage(
      pdf.bytes,
      pageNumber
    );

  console.log("Original page rendered");

  // Preprocess image

  const processed =
    await preprocessingService.preprocess(
      rendered,
      {
        rotation,

        grayscale: true,

        enhanceContrast: true,

        reduceNoise: false,
      }
    );

  // Store test artifacts outside OneDrive

  const root = path.join(
    process.env.LOCALAPPDATA || os.tmpdir(),
    "email-intelligence",
    "preprocessing-tests"
  );

  await mkdir(root, { recursive: true });

  const directory = await mkdtemp(
    path.join(root, "test-")
  );

  await writeFile(
    path.join(directory, "original.png"),
    rendered.bytes
  );

  await writeFile(
    path.join(directory, "processed.png"),
    processed.bytes
  );

  const { bytes, ...metadata } = processed;

  await writeFile(
    path.join(directory, "metadata.json"),

    JSON.stringify(
      {
        sourceSha256: pdf.sha256,
        attachmentId: pdf.attachmentId,
        ...metadata,
      },
      null,
      2
    )
  );

  console.log("Preprocessing successful");

  console.log(metadata);

  console.log("Output directory:", directory);
};

testPreprocessing()
  .catch((error) => {
    console.error(error);

    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });