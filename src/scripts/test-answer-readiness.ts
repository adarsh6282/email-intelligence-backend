import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { AnswerReadinessService } from "../services/answer-readiness.service";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { "mark-ready": { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("Supply one email UUID");
  const result = await new AnswerReadinessService().inspect(positionals[0], { markReady: values["mark-ready"] });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== "READY") process.exitCode = 1;
}

main().catch(() => {
  console.error("Answer readiness check failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
