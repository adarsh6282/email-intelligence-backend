import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { VectorSearchRepository } from "../repositories/vector-search.repository";
import { EmbeddingIndexingService } from "../services/embedding-indexing.service";
import { EmbeddingService } from "../services/embedding.service";
import { step27Queries } from "../config/retrieval-diagnostics";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    compare: { type: "boolean" }, suite: { type: "boolean" }, limit: { type: "string" },
  } });
  const [emailId, ...question] = positionals;
  const limit = Number(values.limit ?? 5);
  if (!emailId || (values.suite ? question.length > 0 : !question.length) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("Supply an email UUID and a question or --suite, with optional --compare and --limit");
  }
  const index = await new EmbeddingIndexingService().run(emailId, { verifyOnly: true, batchSize: 8 });
  if (!index.manifestPath || !index.coverage.complete) throw new Error("No verified complete embedding index");
  const scope = { emailId, documentId: index.documentId, revision: index.revision };
  const embedding = new EmbeddingService();
  if ((await embedding.identity()).storageIdentity !== index.model) {
    throw new Error("Installed query embedding model differs from the verified index");
  }
  const search = new VectorSearchRepository(embedding);
  if (values.suite || values.compare) {
    const runs = [];
    for (const query of values.suite ? step27Queries : [question.join(" ")]) {
      const result = await search.compare(scope, query, limit);
      runs.push({ query, ...result });
      console.log(JSON.stringify({ query, exactMs: result.exact.plan["Execution Time"],
        approximateMs: result.approximate.plan["Execution Time"], hnswUsed: result.hnswUsed,
        recallAtK: result.recallAtK, overlap: result.overlap, exactCount: result.exactCount,
        approximateCount: result.approximateCount }));
    }
    const file = path.join(path.dirname(index.manifestPath), values.suite ? "retrieval-suite.json" : "retrieval-comparison.json");
    await writeFile(file, JSON.stringify({ scope, revision: index.revision, model: index.model, limit, runs }, null, 2));
    console.log("Retrieval evidence and actual plans", file);
  } else {
    console.log(JSON.stringify(await search.search(scope, question.join(" "), limit), null, 2));
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
