import { prisma } from "../config/database";
import { TableAnomalyService } from "../services/table-anomaly.service";
import type { TableFindingSeverity } from "../utils/table-anomaly";

const priority: Record<TableFindingSeverity, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };

async function main() {
  const emailId = process.argv[2];
  if (!emailId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(emailId)) {
    throw new Error("Supply an email ID in UUID format");
  }
  const report = await new TableAnomalyService().inspect(emailId);
  const count = report.categoryCounts;
  console.log("Table anomaly summary");
  console.table({
    "Table cells inspected": report.totalTableCells,
    "Unique anomalous cells": report.uniqueAnomalousCells,
    "Valid numeric ranges": count.NUMERIC_RANGE ?? 0,
    "Valid compound financial ranges": count.COMPOUND_FINANCIAL_RANGE ?? 0,
    "Valid compound financial amounts": count.COMPOUND_FINANCIAL_AMOUNT ?? 0,
    "Footnoted currency declarations": count.FOOTNOTED_CURRENCY_DECLARATION ?? 0,
    "Multiple note references": count.MULTIPLE_NOTE_REFERENCES ?? 0,
    "Potential OCR symbol errors": count.OCR_DASH_SUBSTITUTION ?? 0,
    "Potential combined-value errors": (count.COMBINED_VALUES ?? 0) + (count.MIXED_MONETARY_PERCENTAGE ?? 0),
    "Affected physical pages": report.affectedPages.length,
    "Pages recommended for targeted recovery": report.recoveryPages.length,
    "Anomalous cells with no page": report.anomalousCellsWithoutPage,
  });
  console.log("Findings by category");
  console.table(report.categoryCounts);
  console.log("Findings by severity");
  console.table(report.severityCounts);
  console.log("Anomalies by physical page, sorted by severity-weighted count");
  console.table(report.affectedPages.map(page => ({
    ...page,
    categories: Object.entries(page.categories).map(([type, total]) => type + "=" + total).join(", "),
  })));
  console.log("Pages recommended for targeted extraction recovery");
  console.table(report.recoveryPages.map(({ documentId, pageNumber, recoveryFindings, recoveryScore }) =>
    ({ documentId, pageNumber, recoveryFindings, recoveryScore }),
  ));

  const samples = report.cells
    .filter(cell => cell.findings.some(finding => finding.severity !== "INFO"))
    .sort((a, b) => Math.max(...b.findings.map(finding => priority[finding.severity])) -
      Math.max(...a.findings.map(finding => priority[finding.severity])))
    .slice(0, 12);
  console.log("Sample anomalous cells");
  console.log(JSON.stringify(samples, null, 2));
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
