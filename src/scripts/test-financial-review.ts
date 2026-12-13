import { prisma } from "../config/database";
import { FinancialV6Service } from "../services/financial-v6.service";

async function main() {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const documents = await prisma.document.findMany({ where: { attachment: { emailId } } });
  if (documents.length !== 1) throw new Error("Expected one PDF document");
  const document = documents[0]!;
  const selection = await new FinancialV6Service().selectForDocument(emailId, document.id, document.sourceSha256);
  if (!selection.revision) throw new Error(selection.reason);
  const records = selection.records.filter(record => record.status === "NEEDS_REVIEW");

  const reasons: Record<string, number> = {};

  for (const record of records) {
    for (const reason of record.reviewReasons) {
      reasons[reason] = (reasons[reason] || 0) + 1;
    }
  }

  console.log("Total flagged records:", records.length);

  console.log("\nReview reasons:");

  console.table(
    Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => ({
        reason,
        count,
      }))
  );

  console.log("\nSample flagged values:");

  console.table(
    records.slice(0, 30).map(record => ({
      page: record.pageNumbers.join(","),
      rawValue: record.rawValue,
      measurement: record.measurementType,
      currency: record.currency,
      scale: record.scale,
      rowHeaders: record.rowHeaders.join(" | "),
      columnHeaders: record.columnHeaders.join(" | "),
      reasons: record.reviewReasons.join(" | "),
    }))
  );
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
