import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { FINANCIAL_BASELINE_REVISION } from "../config/financial";
import { FinancialV6Service } from "../services/financial-v6.service";

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { preview: { type: "boolean" }, persist: { type: "boolean" }, "verify-only": { type: "boolean" } },
  });
  const [emailId] = positionals;
  if (positionals.length !== 1 || !emailId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(emailId) ||
      Object.values(values).filter(Boolean).length !== 1) {
    throw new Error("Supply one email UUID and exactly one of --preview, --persist, or --verify-only");
  }
  const service = new FinancialV6Service();
  const result = values.persist ? await service.persist(emailId) :
    values["verify-only"] ? await service.verify(emailId) : await service.preview(emailId);
  const summary = result.summary;
  console.log("Parent financial revision", FINANCIAL_BASELINE_REVISION);
  console.table({ ...("sourceBaseline" in summary ? { "Primary source baseline": summary.sourceBaseline } : { "Financial V5": summary.v5 }),
    "Financial V6": summary.v6 });
  console.table({
    newlyResolved: summary.newlyResolved,
    downgradedCandidates: summary.downgraded,
    cellsWithAnomalyReview: summary.anomalyReview,
    newlyFlaggedExtractionAnomalies: summary.newlyFlaggedAnomalies,
    invalidEvidenceReferences: summary.invalidEvidenceReferences,
    duplicateRecords: summary.duplicates,
    storedRecords: result.stored,
    expectedRecords: summary.v6.total,
  });
  console.table(summary.corrections);
  console.log("Needs-review reasons by frequency");
  console.table(summary.reviewReasons);
  console.log("Verification", JSON.stringify({ ...result, summary: undefined }));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
