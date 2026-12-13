import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { KeywordSearchService, resolveKeywordScope } from "../services/keyword-search.service";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    limit: { type: "string" }, config: { type: "string" }, plan: { type: "boolean" },
  } });
  const [emailId, ...words] = positionals;
  const limit = Number(values.limit ?? "5");
  const config = values.config ?? "english";
  if (!emailId || !words.length || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      (config !== "english" && config !== "simple")) throw new Error("Supply an email UUID, a query, and optional --limit, --config or --plan");
  const result = await new KeywordSearchService().search(await resolveKeywordScope(emailId), words.join(" "), {
    limit, config, explain: values.plan,
  });
  console.log(JSON.stringify({ ...result, postgresExecutionMs: result.plan?.["Execution Time"] ?? null,
    usedIndex: result.plan ? result.indexesUsed.length > 0 : null }, null, 2));
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
