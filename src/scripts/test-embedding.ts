import {
  EmbeddingService,
} from "../services/embedding.service";

async function main() {

  const service = new EmbeddingService();

  const first = await service.embed(
    "Government expenditure increased this year.",
    "SEMANTIC_SIMILARITY"
  );

  const second = await service.embed(
    "Public spending rose during the financial year.",
    "SEMANTIC_SIMILARITY"
  );

  const third = await service.embed(
    "A football team won the championship.",
    "SEMANTIC_SIMILARITY"
  );

  console.log({

    dimensions: first.length,

    relatedSimilarity:
      service.cosineSimilarity(first, second),

    unrelatedSimilarity:
      service.cosineSimilarity(first, third),
  });
}

main().catch((error) => {
  console.error(error);

  process.exitCode = 1;
});