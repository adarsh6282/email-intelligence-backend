import "dotenv/config";

export function loopbackOllamaOrigin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("OLLAMA_BASE_URL must be an HTTP loopback origin");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

export function localOllamaModelTag(value: string) {
  if (!/^[a-z0-9][a-z0-9_.-]*:[a-z0-9][a-z0-9_.-]*$/.test(value) || /cloud/i.test(value)) {
    throw new Error("Ollama requires a locally installed model tag");
  }
  return value;
}

export function readOllamaConfig(env: NodeJS.ProcessEnv = process.env) {
  if ((env.AI_PROVIDER ?? "ollama") !== "ollama") throw new Error("AI_PROVIDER must be ollama");
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("Invalid " + key);
    return value;
  };
  return {
    baseUrl: loopbackOllamaOrigin(env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434"),
    embeddingModel: localOllamaModelTag(env.OLLAMA_EMBEDDING_MODEL ?? "nomic-embed-text:v1.5"),
    answerModel: localOllamaModelTag(env.OLLAMA_ANSWER_MODEL ?? "qwen3:4b"),
    dimensions: integer("EMBEDDING_DIMENSIONS", 768, 768, 768),
    timeoutMs: integer("OLLAMA_TIMEOUT_MS", 120_000, 1, 300_000),
    batchSize: integer("OLLAMA_EMBED_BATCH_SIZE", 16, 1, 32),
    numCtx: integer("OLLAMA_NUM_CTX", 8192, 1024, 32768),
    answerTokens: integer("OLLAMA_ANSWER_TOKENS", 1024, 128, 4096),
  };
}

export const ollamaConfig = readOllamaConfig();
