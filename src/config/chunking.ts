export const chunkingConfig = {
  revision: "hybrid-gemini-v1",

  provider: "google",

  model: "gemini-embedding-001",

  modelRevision: "gemini-embedding-001",

  dimensions: 768,

  maxTokens: 500,

  similarityThreshold: 0.70,
} as const;