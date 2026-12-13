import "dotenv/config";

function bounded(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error("Invalid " + name);
  return value;
}

export const answerSettings = {
  timeoutMs: bounded("ANSWER_REQUEST_TIMEOUT_MS", 150_000, 50, 300_000),
  concurrency: bounded("ANSWER_CONCURRENCY", 1, 1, 4),
};
