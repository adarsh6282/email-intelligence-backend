import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { TableReconciliationService } from "../services/table-reconciliation.service";
import { renderTableReconciliationReport } from "../utils/table-reconciliation-report";

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { pages: { type: "string" }, source: { type: "string" }, "read-only": { type: "boolean" } },
  });
  const [emailId] = positionals;
  const pages = [...new Set(values.pages?.split(",").map(value => Number(value.trim())) ?? [])];
  if (positionals.length !== 1 || !emailId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(emailId) ||
      !pages.length || pages.some(page => !Number.isSafeInteger(page) || page < 1)) {
    throw new Error("Supply an email UUID and --pages with a comma-separated list of physical page numbers");
  }
  const started = performance.now();
  const service = new TableReconciliationService();
  const events: unknown[] = [];
  const record = (event: unknown) => {
    events.push(event);
    console.log(JSON.stringify(event));
  };
  let failures = 0;
  if (!values["read-only"]) {
    try {
      failures = await service.runAlternatives(emailId, pages, values.source, record);
    } catch (error) {
      failures++;
      record({ error: error instanceof Error ? error.message : String(error) });
    }
  }
  const report = await service.reconcile(emailId, pages);
  const totalMs = Math.round(performance.now() - started);
  await writeFile(path.join(report.directory, "report.json"), JSON.stringify({ ...report, totalMs, events }, null, 2));
  await writeFile(path.join(report.directory, "review.html"), renderTableReconciliationReport(report));
  console.table(report.summary);
  console.table(report.pages.flatMap(page => page.tables.map(table => ({
    page: page.pageNumber, table: table.primary.id, decision: table.decision, retained: table.primaryRetained,
    candidate: table.bestCandidateId ?? "none", reviewAttempt: table.bestComparedAttemptId ?? "none",
  }))));
  console.table(report.pages.flatMap(page => page.tables.flatMap(table => table.evidence.map(entry => {
    const comparison = entry.comparison?.tables[0];
    return { page: page.pageNumber, strategy: entry.strategy,
      ms: page.alternatives.find(attempt => attempt.id === entry.attemptId)?.durationMs,
      verdict: entry.comparison?.decision ?? "UNMATCHED",
      missingNumbers: comparison?.lost.numericValues.length, addedNumbers: comparison?.added.numericValues.length,
      missingHeaders: comparison?.lost.headers.length, yearChanges: entry.changedYearAssociations.length,
    };
  }))));
  console.log("Elapsed milliseconds", totalMs);
  console.log("Review artifacts", report.directory);
  if (failures) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
