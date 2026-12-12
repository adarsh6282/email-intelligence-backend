import { prisma } from "../config/database";
import { PdfSourceService } from "../services/pdf-source.service";
import { PdfService } from "../services/pdf.service";
import { DocumentRepository } from "../repositories/document.repository";
import { DocumentService } from "../services/document.service";

const testDocument = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const documentService = new DocumentService(
    new PdfSourceService(),
    new PdfService(),
    new DocumentRepository()
  );

  const result =
    await documentService.inspectDocument(emailId);

  console.log("Document inspection result:", result);

  if (result.inspectionStatus !== "COMPLETE") {
    process.exitCode = 1;
  }
};

testDocument()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });