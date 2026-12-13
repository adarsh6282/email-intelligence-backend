import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { ollamaConfig } from "../config/ollama";
import { EmbeddingIndexingService } from "../services/embedding-indexing.service";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    "verify-only": { type: "boolean" }, limit: { type: "string" }, "batch-size": { type: "string" },
  } });
  const [emailId] = positionals;
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  const batchSize = Number(values["batch-size"] ?? Math.min(8, ollamaConfig.batchSize));
  if (!emailId || positionals.length !== 1 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || values["verify-only"])) ||
      !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > ollamaConfig.batchSize) {
    throw new Error("Supply an email UUID with optional --verify-only, --limit, or --batch-size");
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  try {
    const result = await new EmbeddingIndexingService().run(emailId, {
      verifyOnly: !!values["verify-only"], limit, batchSize, signal: abort.signal,
      onProgress: (verified, planned) => console.log("Embedding progress", JSON.stringify({ verified, planned })),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.coverage.complete && limit === undefined) process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
