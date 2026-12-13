import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { AnswerService } from "../services/answer.service";
import { canonical } from "../utils/financial-v6-evidence";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    output: { type: "string" }, "bypass-cache": { type: "boolean" }, details: { type: "boolean" },
    "verify-persistence": { type: "boolean" },
  } });
  const [emailId, ...words] = positionals;
  if (!emailId || !words.length || values.output !== undefined && !values.output.trim()) throw new Error("Supply an email UUID and question");
  const service = new AnswerService();
  const result = await service.ask(emailId, words.join(" "), { bypassCache: values["bypass-cache"] });
  const { response, rejected, modelCalls, cacheHit } = result;
  let persistenceVerified: boolean | undefined;
  if (values["verify-persistence"]) {
    if (!response.answerId) throw new Error("No committed answer ID returned");
    const stored = await service.detail(emailId, response.answerId);
    const fields = (answer: typeof response) => ({ ...answer, timings: undefined });
    persistenceVerified = !!stored && canonical(fields(stored)) === canonical(fields(response));
    if (!persistenceVerified) throw new Error("Committed answer read-back did not match");
  }
  console.log(JSON.stringify({ ...response, citations: values.details ? response.citations :
    response.citations.map(({ citationId, physicalPages, emailSegmentId, sourceUnitIds, reviewWarnings }) =>
      ({ citationId, physicalPages, emailSegmentId, sourceUnitIds, reviewWarnings })),
  rejected, modelCalls, cacheHit, persistenceVerified }, null, 2));
  if (values.output) await writeFile(values.output, JSON.stringify({ ...result, persistenceVerified }, null, 2) + "\n",
    { flag: "wx", mode: 0o600 });
  if (response.status === "FAILED") process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Answer diagnostic failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
