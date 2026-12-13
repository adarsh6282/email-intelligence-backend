import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { recoveryStrategies, TargetedTableRecoveryService, type RecoveryStrategy } from "../services/targeted-table-recovery.service";

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      pages: { type: "string" },
      limit: { type: "string" },
      strategy: { type: "string", default: "auto" },
      source: { type: "string" },
    },
  });
  const [emailId] = positionals;
  if (positionals.length !== 1 || !emailId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(emailId)) {
    throw new Error("Supply one email UUID and optional --pages, --limit, --strategy, and --source");
  }
  const pages = values.pages?.split(",").map(page => Number(page.trim()));
  if (pages?.some(page => !Number.isSafeInteger(page) || page < 1)) throw new Error("--pages must list positive physical page numbers");
  const limit = Number(values.limit ?? (pages?.length ?? 3));
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  const strategy = values.strategy as RecoveryStrategy;
  if (!recoveryStrategies.includes(strategy)) throw new Error("Unknown strategy. Choose " + recoveryStrategies.join(", "));

  const failures = await new TargetedTableRecoveryService().run(emailId, {
    pages: pages && [...new Set(pages)], limit, strategy, source: values.source,
  }, selection => console.log(JSON.stringify({ selected: selection })),
  result => console.log(JSON.stringify(result)));
  if (failures) process.exitCode = 1;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
