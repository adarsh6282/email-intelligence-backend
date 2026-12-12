import "dotenv/config";

import { createHash } from "node:crypto";

import { GoogleGenAI } from "@google/genai";

import { chunkingConfig } from "../config/chunking";

export type EmbeddingTask =
  | "SEMANTIC_SIMILARITY"
  | "RETRIEVAL_DOCUMENT"
  | "RETRIEVAL_QUERY";

export class EmbeddingService {

  private client: GoogleGenAI;

  private tokenCache = new Map<string, number>();

  constructor() {

    if (
      process.env.ALLOW_GEMINI_PROCESSING !== "true"
    ) {
      throw new Error(
        "External Gemini processing is not authorized"
      );
    }

    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error("Gemini API key is missing");
    }

    this.client = new GoogleGenAI({
      apiKey,
    });
  }

  // 1. Count tokens

  async countTokens(text: string): Promise<number> {

    if (!text.length) {
      return 0;
    }

    const key = createHash("sha256")
      .update(text, "utf8")
      .digest("hex");

    const cached = this.tokenCache.get(key);

    if (cached !== undefined) {
      return cached;
    }

    const response =
      await this.client.models.countTokens({
        model: chunkingConfig.model,

        contents: text,
      });

    const totalTokens = response.totalTokens;

    if (
      typeof totalTokens !== "number" ||
      !Number.isSafeInteger(totalTokens) ||
      totalTokens < 0
    ) {
      throw new Error("Invalid Gemini token count");
    }

    this.tokenCache.set(key, totalTokens);

    return totalTokens;
  }

  // 2. Generate embeddings

  async embed(
    text: string,
    task: EmbeddingTask = "SEMANTIC_SIMILARITY"
  ): Promise<number[]> {

    if (!text.trim()) {
      throw new Error("Cannot embed empty content");
    }

    const tokenCount =
      await this.countTokens(text);

    if (
      tokenCount > chunkingConfig.maxTokens
    ) {
      throw new Error(
        "Embedding token limit exceeded"
      );
    }

    const response =
      await this.client.models.embedContent({

        model: chunkingConfig.model,

        contents: text,

        config: {
          taskType: task,

          outputDimensionality:
            chunkingConfig.dimensions,
        },
      });

    const vector =
      response.embeddings?.[0]?.values;

    if (
      !vector ||
      vector.length !== chunkingConfig.dimensions ||
      vector.some(
        (value) => !Number.isFinite(value)
      )
    ) {
      throw new Error("Invalid Gemini embedding");
    }

    return this.normalizeVector(vector);
  }

  // 3. Normalize vectors

  private normalizeVector(
    vector: number[]
  ): number[] {

    const magnitude = Math.sqrt(
      vector.reduce(
        (sum, value) => sum + value * value,
        0
      )
    );

    if (
      !Number.isFinite(magnitude) ||
      magnitude === 0
    ) {
      throw new Error("Invalid vector magnitude");
    }

    return vector.map(
      (value) => value / magnitude
    );
  }

  // 4. Calculate cosine similarity

  cosineSimilarity(
    first: number[],
    second: number[]
  ): number {

    if (
      first.length !== chunkingConfig.dimensions ||
      second.length !== chunkingConfig.dimensions
    ) {
      throw new Error("Invalid vector dimensions");
    }

    let dot = 0;
    let magnitudeA = 0;
    let magnitudeB = 0;

    for (let i = 0; i < first.length; i++) {

      const a = first[i]!;
      const b = second[i]!;

      dot += a * b;

      magnitudeA += a * a;
      magnitudeB += b * b;
    }

    const denominator =
      Math.sqrt(magnitudeA) *
      Math.sqrt(magnitudeB);

    if (
      !Number.isFinite(denominator) ||
      denominator === 0
    ) {
      throw new Error("Invalid vector magnitude");
    }

    return Math.max(
      -1,
      Math.min(1, dot / denominator)
    );
  }
}