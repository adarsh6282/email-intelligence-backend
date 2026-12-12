import { createHash } from "node:crypto";

import { prisma } from "../config/database";

import type {
  ValidationReport,
} from "../types/validation.types";

export class ValidationRepository {

  async saveReport(report: ValidationReport) {

    const reportJson = JSON.stringify(report);

    const reportSha256 = createHash("sha256")
      .update(reportJson, "utf8")
      .digest("hex");

    const validationRun =
      await prisma.validationRun.create({
        data: {
          documentId: report.documentId,

          revision: report.revision,

          status: report.status,

          totalPages: report.totalPages,
          checkedPages: report.checkedPages,

          blockingCount: report.blockingCount,
          reviewCount: report.reviewCount,

          reportJson,
          reportSha256,
        },
      });

    // Verify committed data

    const stored =
      await prisma.validationRun.findUniqueOrThrow({
        where: {
          id: validationRun.id,
        },
      });

    const storedHash = createHash("sha256")
      .update(stored.reportJson, "utf8")
      .digest("hex");

    if (
      storedHash !== reportSha256 ||
      stored.reportSha256 !== reportSha256 ||
      stored.status !== report.status ||
      stored.blockingCount !== report.blockingCount ||
      stored.reviewCount !== report.reviewCount
    ) {
      throw new Error("Validation report integrity failed");
    }

    return stored.id;
  }
}