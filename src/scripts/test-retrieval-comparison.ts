import { writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../config/database";
import { keywordFollowUpQueries, step27Queries } from "../config/retrieval-diagnostics";
import { VectorSearchRepository } from "../repositories/vector-search.repository";
import { EmbeddingIndexingService } from "../services/embedding-indexing.service";
import { EmbeddingService } from "../services/embedding.service";
import { KeywordSearchService, resolveKeywordScope } from "../services/keyword-search.service";
import { compareIndependentRanks } from "../utils/retrieval-comparison";

async function main() {
  const [emailId, ...words] = process.argv.slice(2);
  if (!emailId) throw new Error("Supply an email UUID and optionally one query");
  const scope = await resolveKeywordScope(emailId);
  const lexical = await new KeywordSearchService().prepare(scope);
  if (!lexical) throw new Error("No authorized document for comparison");
  const index = await new EmbeddingIndexingService().run(emailId, { verifyOnly: true, batchSize: 8 });
  if (!index.manifestPath || !index.coverage.complete || index.documentId !== scope.documentId ||
      index.chunkOutputHash !== lexical.manifest.outputHash) throw new Error("The vector and keyword corpora differ");
  const embedding = new EmbeddingService();
  if ((await embedding.identity()).storageIdentity !== index.model) throw new Error("The local query model differs from the index");
  const vector = new VectorSearchRepository(embedding);
  const runs = [];
  for (const query of words.length ? [words.join(" ")] : [...step27Queries, ...keywordFollowUpQueries]) {
    const english = await lexical.search(query, { config: "english", limit: 20, explain: true });
    const simple = await lexical.search(query, { config: "simple", limit: 20, explain: true });
    const start = performance.now();
    const neighbors = await vector.search({ ...scope, revision: index.revision }, query, 20);
    const vectorWallMs = performance.now() - start;
    const comparisons = { english: compareIndependentRanks(english.results, neighbors),
      simple: compareIndependentRanks(simple.results, neighbors) };
    runs.push({ query, english, simple, vector: { results: neighbors, wallMs: vectorWallMs }, comparisons });
    console.log(JSON.stringify({ query, englishCount: english.matchedCount, englishMs: english.plan?.["Execution Time"],
      simpleCount: simple.matchedCount, simpleMs: simple.plan?.["Execution Time"], vectorCount: neighbors.length, vectorWallMs,
      englishOverlap: comparisons.english.map(result => result.overlap), simpleOverlap: comparisons.simple.map(result => result.overlap) }));
  }
  const filename = path.join(path.dirname(index.manifestPath),
    words.length ? "keyword-vector-comparison-query.json" : "keyword-vector-comparison.json");
  await writeFile(filename, JSON.stringify({
    scope, revision: index.revision, chunkOutputHash: index.chunkOutputHash, model: index.model, limits: [5, 10, 20],
    limitations: ["No independently labeled relevance set. Overlap counts agreement between retrieval methods.",
      "Vector wall time includes local query inference and database retrieval.",
      "Text search uses PostgreSQL ts_rank_cd with lexical and literal constraints.",
      "Lexical candidates and vector candidates are separate ranked lists."], runs,
  }, null, 2), { mode: 0o600 });
  console.log("Local retrieval comparison", filename);
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
