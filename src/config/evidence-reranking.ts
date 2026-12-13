export const evidenceWeights = {
  rrf: 30, subject: 4, phrase: 2, period: 3, scope: 3, restatement: 2, measurement: 2,
  answerBearing: 8, context: 1, provenance: 1, source: 2, mismatch: -4, questionEcho: -9,
} as const;

type EvidenceWeights = Record<keyof typeof evidenceWeights, number>;
export interface EvidenceRerankingOptions {
  candidateK?: number;
  topK?: number;
  maxAdditionalSearches?: number;
  weights?: Partial<EvidenceWeights>;
}

export function evidenceRerankingConfig(options: EvidenceRerankingOptions = {}) {
  const { candidateK = 20, topK = 8, maxAdditionalSearches = 4 } = options;
  if (!Number.isInteger(candidateK) || candidateK < 1 || candidateK > 50 ||
      !Number.isInteger(topK) || topK < 1 || topK > candidateK ||
      !Number.isInteger(maxAdditionalSearches) || maxAdditionalSearches < 0 || maxAdditionalSearches > 8) {
    throw new Error("Use 1–50 candidates, 1–candidateK selected results, and 0–8 additional searches");
  }
  const weights: EvidenceWeights = { ...evidenceWeights, ...options.weights };
  for (const key of Object.keys(evidenceWeights) as (keyof EvidenceWeights)[]) {
    const value = weights[key];
    if (!Number.isFinite(value) || Math.abs(value) > 100 ||
        (evidenceWeights[key] < 0 ? value > 0 : value < 0)) throw new Error("Invalid evidence weight " + key);
  }
  return { candidateK, topK, maxAdditionalSearches, weights };
}
