import { prisma } from "../config/database";

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";

import path from "node:path";
import os from "node:os";

import { PdfSourceService } from "../services/pdf-source.service";
import { PageRenderService } from "../services/page-render.service";

const testPageRender = async () => {

  const emailId = process.argv[2];

  const pageNumber = Number(process.argv[3] || 1);

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const pdfSourceService = new PdfSourceService();

  const pageRenderService = new PageRenderService();

  // Download verified PDF from S3

  const pdf = await pdfSourceService.getPdf(emailId);

  console.log("PDF retrieved:", pdf.filename);

  // Render selected physical page

  const rendered = await pageRenderService.renderPage(
    pdf.bytes,
    pageNumber
  );

  // Store test artifacts outside OneDrive

  const root = path.join(
    process.env.LOCALAPPDATA || os.tmpdir(),
    "email-intelligence",
    "render-tests"
  );

  await mkdir(root, { recursive: true });

  const directory = await mkdtemp(
    path.join(root, "render-")
  );

  const imagePath = path.join(
    directory,
    `page-${pageNumber}.png`
  );

  const { bytes, ...metadata } = rendered;

  await writeFile(imagePath, bytes, { flag: "wx" });

  await writeFile(
    path.join(directory, "metadata.json"),
    JSON.stringify(
      {
        attachmentId: pdf.attachmentId,
        sourceSha256: pdf.sha256,
        ...metadata,
      },
      null,
      2
    ),
    { flag: "wx" }
  );

  console.log({
    ...metadata,
    imagePath,
  });
};

testPageRender()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });