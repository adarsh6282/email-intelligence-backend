import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { localOllamaModelTag, loopbackOllamaOrigin, ollamaConfig } from "../config/ollama";

const tagsSchema = z.object({ models: z.array(z.object({ name: z.string(), digest: z.string() })) });
const showSchema = z.object({
  capabilities: z.array(z.string()).optional(),
  model_info: z.record(z.string(), z.unknown()).optional(),
  remote_host: z.string().optional(),
  remote_model: z.string().optional(),
});
const timing = { total_duration: z.number().optional(), load_duration: z.number().optional(),
  prompt_eval_count: z.number().optional(), eval_count: z.number().optional() };

class OllamaHttpError extends Error {
  constructor(readonly status: number) { super("Local Ollama HTTP " + status); }
}

export class OllamaClient {
  readonly stats = { requests: 0, retries: 0, errors: 0, wallMs: 0, reportedModelMs: 0, loadMs: 0, promptTokens: 0, outputTokens: 0,
    promptTokenReports: 0 };

  readonly config: Readonly<typeof ollamaConfig>;
  constructor(config = ollamaConfig, private readonly fetcher = fetch) {
    this.config = Object.freeze({
      ...config, baseUrl: loopbackOllamaOrigin(config.baseUrl),
      embeddingModel: localOllamaModelTag(config.embeddingModel), answerModel: localOllamaModelTag(config.answerModel),
    });
  }

  private async request<T>(path: string, schema: z.ZodType<T>, body?: object, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const start = performance.now();
      this.stats.requests++;
      try {
        const deadline = AbortSignal.timeout(this.config.timeoutMs);
        const response = await this.fetcher(this.config.baseUrl + path, {
          method: body ? "POST" : "GET", redirect: "manual",
          headers: body ? { "Content-Type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        if (!response.ok) throw new OllamaHttpError(response.status);
        return schema.parse(await response.json());
      } catch (error) {
        this.stats.errors++;
        signal?.throwIfAborted();
        const transient = error instanceof TypeError ||
          error instanceof DOMException && error.name === "TimeoutError" ||
          error instanceof OllamaHttpError && [429, 502, 503, 504].includes(error.status);
        if (!transient || attempt >= 1) {
          if (transient) throw new Error("Local Ollama request failed or timed out at " + path, { cause: error });
          throw error;
        }
        this.stats.retries++;
      } finally {
        this.stats.wallMs += performance.now() - start;
      }
      await delay(150, undefined, { signal });
    }
  }

  tags(signal?: AbortSignal) { return this.request("/api/tags", tagsSchema, undefined, signal); }
  version(signal?: AbortSignal) { return this.request("/api/version", z.object({ version: z.string() }), undefined, signal); }
  running(signal?: AbortSignal) {
    return this.request("/api/ps", z.object({ models: z.array(z.object({
      name: z.string(), size: z.number().optional(), size_vram: z.number().optional(),
    })) }), undefined, signal);
  }

  async model(name: string, capability: "embedding" | "completion", signal?: AbortSignal) {
    localOllamaModelTag(name);
    const installed = (await this.tags(signal)).models.find(model => model.name === name);
    if (!installed || !/^(?:sha256:)?[0-9a-f]{64}$/.test(installed.digest)) throw new Error("Local Ollama model is missing: " + name);
    const show = await this.request("/api/show", showSchema, { model: name }, signal);
    if (show.remote_host || show.remote_model || !show.capabilities?.includes(capability)) {
      throw new Error("Installed model does not support local " + capability + ": " + name);
    }
    const contextLength = Object.entries(show.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1];
    return { name, digest: installed.digest.replace(/^sha256:/, ""),
      contextLength: typeof contextLength === "number" && contextLength > 0 ? contextLength : null };
  }

  private record(result: z.infer<z.ZodObject<typeof timing>>) {
    this.stats.reportedModelMs += (result.total_duration ?? 0) / 1e6;
    this.stats.loadMs += (result.load_duration ?? 0) / 1e6;
    this.stats.promptTokens += result.prompt_eval_count ?? 0;
    this.stats.promptTokenReports += Number(result.prompt_eval_count !== undefined);
    this.stats.outputTokens += result.eval_count ?? 0;
  }

  async embed(input: string[], contextLength: number, signal?: AbortSignal) {
    if (!input.length || input.length > this.config.batchSize) throw new Error("Invalid Ollama embedding batch size");
    const result = await this.request("/api/embed", z.object({ embeddings: z.array(z.array(z.number())), ...timing }), {
      model: this.config.embeddingModel, input, truncate: false, options: { num_ctx: contextLength }, keep_alive: "2m",
    }, signal);
    this.record(result);
    return result.embeddings;
  }

  async chat(messages: { role: "system" | "user"; content: string }[], format: object, signal?: AbortSignal,
    contextLength = this.config.numCtx) {
    const result = await this.request("/api/chat", z.object({ model: z.string().optional(), message: z.object({ content: z.string() }),
      done: z.literal(true), done_reason: z.string().optional(), ...timing }), {
      model: this.config.answerModel, messages, format, stream: false, think: false,
      options: { temperature: 0, num_ctx: contextLength, num_predict: this.config.answerTokens }, keep_alive: 0,
    }, signal);
    this.record(result);
    if (result.done_reason === "length") throw new Error("Ollama answer exceeded its output budget");
    if (result.model && result.model !== this.config.answerModel) throw new Error("Ollama answered with another model");
    return result.message.content;
  }
}
