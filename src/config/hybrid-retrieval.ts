import type { TextSearchConfig } from "../utils/keyword-query";

export interface HybridRetrievalConfig {
  vectorTopK: number;
  keywordTopK: number;
  finalTopK: number;
  rrfConstant: number;
  vectorWeight: number;
  keywordWeight: number;
  keywordConfiguration: TextSearchConfig;
}

export const hybridRetrievalDefaults: Readonly<HybridRetrievalConfig> = Object.freeze({
  vectorTopK: 40,
  keywordTopK: 40,
  finalTopK: 20,
  rrfConstant: 60,
  vectorWeight: 1,
  keywordWeight: 1,
  keywordConfiguration: "simple",
});

export type RrfConfig = Pick<HybridRetrievalConfig, "rrfConstant" | "vectorWeight" | "keywordWeight">;

export function validateRrfConfig(config: RrfConfig) {
  if (!Number.isSafeInteger(config.rrfConstant) || config.rrfConstant < 1 || config.rrfConstant > 10_000) {
    throw new Error("rrfConstant must be an integer from 1 to 10000");
  }
  for (const weight of ["vectorWeight", "keywordWeight"] as const) {
    if (!Number.isFinite(config[weight]) || config[weight] <= 0 || config[weight] > 1000) {
      throw new Error(weight + " must be greater than zero and at most 1000");
    }
  }
}

export function hybridRetrievalConfig(overrides: Partial<HybridRetrievalConfig> = {}): HybridRetrievalConfig {
  const config = { ...hybridRetrievalDefaults, ...overrides };
  for (const key of ["vectorTopK", "keywordTopK", "finalTopK"] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > 50) {
      throw new Error(key + " must be an integer from 1 to 50");
    }
  }
  if (config.keywordConfiguration !== "english" && config.keywordConfiguration !== "simple") {
    throw new Error("keywordConfiguration must be english or simple");
  }
  validateRrfConfig(config);
  return config;
}
