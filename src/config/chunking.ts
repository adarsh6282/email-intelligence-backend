export const chunkingConfig = {
  revision: "hybrid-ollama-nomic-v1-financial-v6",
  algorithm: "adjacent-paragraph-and-evidence-rows-v1",
  provider: "ollama",
  dimensions: 768,

  maxTokens: 500,

  similarityThreshold: 0.78,
} as const;

export const supplementalCheckpoint = "SUPPLEMENTAL_EVIDENCE_PENDING";
export const supplementalChunkRevision = (hash: string) => `${chunkingConfig.revision}-supplemental-v1-${hash}`;
export function isSupplementalChunkRevision(revision: string) {
  const hash = revision.slice(-64);
  return /^[a-f0-9]{64}$/.test(hash) && revision === supplementalChunkRevision(hash);
}
