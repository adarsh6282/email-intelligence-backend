import { prisma } from "../config/database";

import {
  ValidationService,
} from "../services/validation.service";

import {
  ValidationRepository,
} from "../repositories/validation.repository";

const testValidation = async () => {

  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const validationService =
    new ValidationService();

  const validationRepository =
    new ValidationRepository();

  const report =
    await validationService.validateDocument(
      emailId
    );

  const saved =
    await validationRepository.saveReport(
      report
    );

  console.log({
    validationId: saved.id,
    validationSha256: saved.sha256,

    documentId: report.documentId,

    status: report.status,
    validationRevision: report.revision,
    activeFinancialRevision: report.financialRevision,
    financialManifestHash: report.financialManifestHash,
    financialRevisionHash: report.financialRevisionHash,
    retrievalEligible: report.retrievalEligible,
    financialCoverage: report.financialCoverage,
    financialCalculation: report.financialCalculation,

    totalPages: report.totalPages,
    checkedPages: report.checkedPages,

    totalBatches: report.totalBatches,
    normalizedBatches: report.normalizedBatches,

    financialCells: report.financialCells,
    threadSegments: report.threadSegments,

    blockingCount: report.blockingCount,
    reviewCount: report.reviewCount,
  });

  // Group validation issues by code

  const summary: Record<string, number> = {};

  for (const issue of report.issues) {

    summary[issue.code] =
      (summary[issue.code] ?? 0) + 1;
  }

  console.table(summary);

  if (report.status === "BLOCKED") {
    process.exitCode = 1;
  }
};

testValidation()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
