import { chunkingConfig } from "../config/chunking";
import { EmbeddingService } from "../services/embedding.service";
import { OllamaAnswerService } from "../services/ollama-answer.service";
import { OllamaClient } from "../services/ollama-client";

async function main() {
  const start = performance.now();
  const client = new OllamaClient();
  const [tags, version] = await Promise.all([client.tags(), client.version()]);
  console.log("Local Ollama available", version.version);
  console.table(tags.models);
  const embedding = new EmbeddingService(client);
  const identity = await embedding.identity();
  const vectors = await embedding.embedBatch([
    "Government expenditure increased this year.",
    "Public spending rose during the financial year.",
    "A football team won the championship.",
  ]);
  const related = embedding.cosineSimilarity(vectors[0]!, vectors[1]!);
  const unrelated = embedding.cosineSimilarity(vectors[0]!, vectors[2]!);
  if (related < chunkingConfig.similarityThreshold || unrelated >= chunkingConfig.similarityThreshold) {
    throw new Error("Synthetic comparisons do not bracket the configured clustering threshold");
  }
  const loadedAfterEmbedding = await client.running().catch(() => null);
  console.log(JSON.stringify({ embedding: identity, batchResponseCount: vectors.length,
    finiteNormalizedVectors: true, related, unrelated, threshold: chunkingConfig.similarityThreshold,
    loadedAfterEmbedding, embeddingTiming: { ...client.stats },
  }, null, 2));
  const answer = new OllamaAnswerService(client);
  const evidence = [{ chunkId: "synthetic-chunk", sourceUnitIds: ["synthetic-source"], pages: [1],
    text: "The renewal estimate is USD 1,200.00.", needsReview: false }];
  const result = await answer.answer("What is the renewal estimate? Quote the supporting sentence.", evidence);
  if (result.status !== "ANSWERED") throw new Error("Synthetic answer did not cite the supplied estimate");
  const unsupported = await answer.answer("Who approved the renewal?", evidence);
  if (unsupported.status !== "INSUFFICIENT_EVIDENCE") throw new Error("Synthetic answer did not abstain");
  console.log(JSON.stringify({ structuredValidation: "passed", result, unsupported, stats: client.stats,
    wallMs: Math.round(performance.now() - start) }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
