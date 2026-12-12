import { createHash } from "node:crypto";

import { prisma } from "../config/database";

import { chunkingConfig } from "../config/chunking";

import type {
  ChunkInput,
} from "../types/chunking.types";

export class ChunkRepository {

  async saveChunks(
    documentId: string,
    chunks: ChunkInput[]
  ) {

    if (chunks.length === 0) {
      throw new Error("No chunks available");
    }

    const keys = new Set(
      chunks.map((chunk) => chunk.chunkKey)
    );

    if (keys.size !== chunks.length) {
      throw new Error("Duplicate chunk identities");
    }

    for (const chunk of chunks) {

      const contentHash = createHash("sha256")
        .update(chunk.content, "utf8")
        .digest("hex");

      if (
        chunk.documentId !== documentId ||

        chunk.revision !== chunkingConfig.revision ||

        chunk.contentSha256 !== contentHash ||

        chunk.tokenCount >
          chunkingConfig.maxTokens
      ) {
        throw new Error("Invalid chunk");
      }
    }

    await prisma.$transaction(async (tx) => {

      for (let i = 0; i < chunks.length; i += 100) {

        await tx.chunk.createMany({
          data: chunks.slice(i, i + 100),

          skipDuplicates: true,
        });
      }

      const stored = await tx.chunk.findMany({
        where: {
          documentId,
          revision: chunkingConfig.revision,
        },
      });

      this.verify(chunks, stored);

    }, { timeout: 120000 });

    // Verify committed database records.

    const committed = await prisma.chunk.findMany({
      where: {
        documentId,
        revision: chunkingConfig.revision,
      },
    });

    this.verify(chunks, committed);

    return {
      totalChunks: committed.length,

      narrativeChunks: committed.filter(
        (chunk) => chunk.type === "NARRATIVE"
      ).length,

      tableChunks: committed.filter(
        (chunk) => chunk.type === "TABLE"
      ).length,

      chartChunks: committed.filter(
        (chunk) => chunk.type === "CHART"
      ).length,

      pictureChunks: committed.filter(
        (chunk) => chunk.type === "PICTURE"
      ).length,

      emailChunks: committed.filter(
        (chunk) => chunk.type === "EMAIL"
      ).length,

      reviewChunks: committed.filter(
        (chunk) => chunk.needsReview
      ).length,
    };
  }

  private verify(
    expected: ChunkInput[],
    actual: ChunkInput[]
  ) {

    if (expected.length !== actual.length) {
      throw new Error(
        "Stored chunk count differs from expected count"
      );
    }

    const storedByKey = new Map(
      actual.map(
        (chunk) => [chunk.chunkKey, chunk]
      )
    );

    for (const chunk of expected) {

      const stored = storedByKey.get(
        chunk.chunkKey
      );

      if (!stored) {
        throw new Error("Persisted chunk missing");
      }

      const keys = Object.keys(chunk) as
        (keyof ChunkInput)[];

      for (const key of keys) {

        if (
          JSON.stringify(chunk[key]) !==
          JSON.stringify(stored[key])
        ) {
          throw new Error(
            `Chunk readback mismatch: ${key}`
          );
        }
      }
    }
  }
}