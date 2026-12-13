export const chunkingConfig = {
  revision: "hybrid-ollama-nomic-v1-financial-v6",
  algorithm: "adjacent-paragraph-and-evidence-rows-v1",
  provider: "ollama",
  dimensions: 768,

  maxTokens: 500,

  similarityThreshold: 0.78,
} as const;
