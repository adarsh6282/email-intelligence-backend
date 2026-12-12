import { prisma } from "../config/database";

import {
  EmbeddingService,
} from "../services/embedding.service";

import {
  ChunkingService,
} from "../services/chunking.service";

import {
  ChunkRepository,
} from "../repositories/chunk.repository";

import {
  ValidationService,
} from "../services/validation.service";

async function main() {

  const emailId = process.argv[2];

  const preview =
    process.argv.includes("--preview");

  if (!emailId) {
    throw new Error("Email ID required");
  }

  // Validate current document state.

  const validationService =
    new ValidationService();

  const report =
    await validationService.validateDocument(
      emailId
    );

  console.log("Validation:", report.status);

  if (
    report.status === "BLOCKED" &&
    !preview
  ) {
    throw new Error(
      "Document is incomplete. Use --preview for diagnostic testing."
    );
  }

  const embeddingService =
    new EmbeddingService();

  const chunkingService =
    new ChunkingService(embeddingService);

  const chunks =
    await chunkingService.createChunks(
      emailId
    );

  console.log({
    generatedChunks: chunks.length,

    maxTokens: Math.max(
      0,
      ...chunks.map((chunk) => chunk.tokenCount)
    ),

    needsReview: chunks.filter(
      (chunk) => chunk.needsReview
    ).length,
  });

  if (preview) {

    console.log(
      "Preview mode: chunks will not be persisted."
    );

    console.table(
      chunks.slice(0, 10).map((chunk) => ({
        type: chunk.type,
        pages: chunk.pageNumbers.join(", "),
        tokens: chunk.tokenCount,
        sourceUnits: chunk.sourceUnitIds.length,
        needsReview: chunk.needsReview,
      }))
    );

    return;
  }

  const repository = new ChunkRepository();

  const result = await repository.saveChunks(
    report.documentId,
    chunks
  );

  console.log("Chunk persistence:", result);
}

main()
  .catch((error) => {
    console.error(error);

    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });