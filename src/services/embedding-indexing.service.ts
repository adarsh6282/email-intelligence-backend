import { access, link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ollamaConfig } from "../config/ollama";
import { artifactPath } from "../config/workspace-profile";
import { ChunkRepository } from "../repositories/chunk.repository";
import { EmbeddingRepository } from "../repositories/embedding.repository";
import { auditEmbeddingRows, documentEmbeddingTask, encodeVector, storageModel, vectorEncoding } from "../utils/embedding-integrity";
import { canonical, sha256 } from "../utils/financial-v6-evidence";
import { verifyChunkCoverage, verifyChunkManifest } from "./chunk-verification.service";
import { EmbeddingService, embeddingPrefixes } from "./embedding.service";
import { OllamaClient } from "./ollama-client";
import { ValidationService } from "./validation.service";
import type { ValidationReport } from "../types/validation.types";
import { chunkingConfig } from "../config/chunking";

async function checkManifest(emailId: string, manifest: { revision: string }, publish: boolean) {
  const directory = artifactPath("embeddings", manifest.revision, emailId);
  const file = path.join(directory, "manifest.json");
  if (publish) {
    await mkdir(directory, { recursive: true });
    const temp = path.join(directory, randomUUID() + ".tmp");
    await writeFile(temp, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    try { await link(temp, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { await unlink(temp); }
  }
  if (canonical(JSON.parse(await readFile(file, "utf8"))) !== canonical(manifest)) {
    throw new Error("Committed embeddings differ from the immutable index manifest");
  }
  return file;
}

export async function assertDigest(client: OllamaClient, name: string, digest: string, signal?: AbortSignal) {
  const model = (await client.tags(signal)).models.find(entry => entry.name === name);
  if (model?.digest.replace(/^sha256:/, "") !== digest) throw new Error("Ollama model digest changed during indexing");
}

export class EmbeddingIndexingService {
  constructor(private readonly repository = new EmbeddingRepository()) {}

  async run(emailId: string, options: { verifyOnly: boolean; limit?: number; batchSize: number; signal?: AbortSignal;
    stagedReport?: ValidationReport; reusePrimary?: boolean;
    onProgress?: (count: number, target: number) => void }) {
    const started = performance.now();
    options.signal?.throwIfAborted();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(emailId)) throw new Error("Invalid email UUID");
    const schema = await this.repository.inspectSchema();
    const report = options.stagedReport ?? await new ValidationService().validateDocument(emailId);
    const scope = { emailId, documentId: report.documentId, revision: report.chunkRevision ?? chunkingConfig.revision };
    if (options.stagedReport && !report.chunkRevision) throw new Error("Expected a supplemental staged validation report");
    const chunks = await new ChunkRepository().readCommitted(scope.documentId, scope.revision);
    const chunkManifest = await verifyChunkCoverage(emailId, report, chunks);
    await verifyChunkManifest(emailId, chunkManifest);
    const eligible = await this.repository.listChunks(scope);
    const matchChunks = () => eligible.length === chunks.length && eligible.every((chunk, index) =>
      chunk.chunkKey === chunks[index]?.chunkKey && chunk.content === chunks[index]?.content &&
      chunk.contentSha256 === chunks[index]?.contentSha256);
    if (!matchChunks()) throw new Error("Eligible chunks changed after manifest verification");
    const { model: name, digest, dimensions } = chunkManifest.embedding;
    const model = storageModel(name, digest);
    let before = auditEmbeddingRows(eligible, await this.repository.readRows(scope), model);
    let embedding: EmbeddingService | undefined;
    let generated = 0, inserted = 0, reused = 0;
    if (!options.verifyOnly) {
      if (Object.values(before.errors).some(count => count > 0)) {
        throw new Error("Conflicting existing embeddings: " + JSON.stringify(before.errors));
      }
      if (!before.complete) {
        try {
          await access(artifactPath("embeddings", chunkManifest.revision, emailId, "manifest.json"));
          throw new Error("Embedding manifest exists without complete committed vectors");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (options.reusePrimary) {
          options.signal?.throwIfAborted();
          reused = await this.repository.reusePrimaryVectors(scope, model);
          before = auditEmbeddingRows(eligible, await this.repository.readRows(scope), model);
          if (Object.values(before.errors).some(count => count > 0)) throw new Error("Reused embeddings failed integrity checks");
        }
      }
      if (!before.complete) {
        options.signal?.throwIfAborted();
        embedding = new EmbeddingService(new OllamaClient({ ...ollamaConfig, batchSize: options.batchSize }));
        const identity = await embedding.identity(options.signal);
        if (identity.storageIdentity !== model || identity.dimensions !== dimensions) {
          throw new Error("Installed Ollama embedding model differs from the chunk manifest");
        }
        const missingIds = new Set(before.missing);
        const pending = eligible.filter(chunk => missingIds.has(chunk.id)).slice(0, options.limit);
        for (let offset = 0; offset < pending.length; offset += options.batchSize) {
          options.signal?.throwIfAborted();
          const batch = pending.slice(offset, offset + options.batchSize);
          const vectors = await embedding.embedBatch(batch.map(chunk => chunk.content), documentEmbeddingTask, options.signal);
          await assertDigest(embedding.client, name, digest, options.signal);
          options.signal?.throwIfAborted();
          inserted += await this.repository.persistBatch(scope, model, batch.map((chunk, index) => ({
            chunk, vector: encodeVector(vectors[index]!),
          })));
          generated += batch.length;
          if (offset === 0 || generated % 512 === 0 || generated === pending.length) options.onProgress?.(generated, pending.length);
        }
      }
    }
    const current = await this.repository.listChunks(scope);
    if (canonical(current.map(({ content: _, ...chunk }) => chunk)) !==
        canonical(eligible.map(({ content: _, ...chunk }) => chunk))) throw new Error("Eligible chunks changed during indexing");
    const audit = auditEmbeddingRows(eligible, await this.repository.readRows(scope), model);
    const coverage = { eligible: eligible.length, verified: audit.verified.size, missingEmbeddings: audit.missing.length,
      ...audit.errors, percentage: 100 * audit.verified.size / eligible.length, complete: audit.complete };
    const manifest = {
      algorithm: "ollama-document-index-v1", vectorEncoding, ...scope, revision: chunkManifest.revision,
      chunkOutputHash: chunkManifest.outputHash, model, digest, dimensions, taskType: documentEmbeddingTask,
      prefix: embeddingPrefixes.RETRIEVAL_DOCUMENT, coverage,
      outputHash: sha256(canonical([...audit.verified].sort(([a], [b]) => a.localeCompare(b)))),
    };
    options.signal?.throwIfAborted();
    const manifestPath = audit.complete ? await checkManifest(emailId, manifest, !options.verifyOnly) : null;
    const loaded = embedding ? await embedding.client.running().catch(() => null) : null;
    return { schema, ...manifest, manifestPath, existingVerified: before.verified.size, generated, inserted, reused,
      batchSize: options.batchSize, ollama: embedding?.client.stats ?? { requests: 0, errors: 0, retries: 0 },
      loaded, elapsedMs: Math.round(performance.now() - started) };
  }
}
