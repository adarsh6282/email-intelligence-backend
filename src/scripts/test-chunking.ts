import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import { ChunkRepository } from "../repositories/chunk.repository";
import { ChunkingService } from "../services/chunking.service";
import { missingVisualPages, verifyChunkCoverage, verifyChunkManifest } from "../services/chunk-verification.service";
import { EmbeddingService } from "../services/embedding.service";
import { ValidationService } from "../services/validation.service";

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { preview: { type: "boolean" }, "verify-only": { type: "boolean" } },
  });
  const [emailId] = positionals;
  if (positionals.length !== 1 || !emailId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(emailId) ||
      values.preview && values["verify-only"]) throw new Error("Supply one email UUID and optionally --preview or --verify-only");
  const start = performance.now();
  const report = await new ValidationService().validateDocument(emailId);
  if (!report.retrievalEligible) throw new Error("Document validation blocks Ollama chunk generation or verification");
  const repository = new ChunkRepository();
  if (values["verify-only"]) {
    const verified = await verifyChunkCoverage(emailId, report, await repository.readCommitted(report.documentId, report.chunkRevision));
    console.log(JSON.stringify({ ...verified, ...await verifyChunkManifest(emailId, verified),
      mode: "verify-only", wallMs: Math.round(performance.now() - start) }, null, 2));
    return;
  }
  if (report.chunkRevision && !values.preview) throw new Error("Use --verify-only for the active supplemental revision");

  const embedding = new EmbeddingService();
  const identity = await embedding.identity();
  const { version } = await embedding.client.version();
  const chunking = new ChunkingService(embedding);
  const maxPages = values.preview ? 8 : undefined;
  const chunks = await chunking.createChunks(emailId, { maxPages, missingVisualPages: missingVisualPages(report), report });
  const installed = (await embedding.client.tags()).models.find(model => model.name === identity.model);
  if (installed?.digest.replace(/^sha256:/, "") !== identity.digest) throw new Error("Embedding digest changed during chunking");
  if (values.preview) {
    console.log(JSON.stringify({ mode: "bounded-preview", physicalPages: maxPages, revision: report.chunkRevision ?? chunkingConfig.revision,
      chunks: chunks.length, maximumEstimatedTokens: Math.max(0, ...chunks.map(chunk => chunk.tokenCount)),
      reviewChunks: chunks.filter(chunk => chunk.needsReview).length,
      embedding: identity, ollama: embedding.client.stats, wallMs: Math.round(performance.now() - start) }, null, 2));
    return;
  }
  const verified = await verifyChunkCoverage(emailId, report, chunks);
  const persistence = await repository.saveChunks(report.documentId, chunks);
  const readBack = await verifyChunkCoverage(emailId, report, await repository.readCommitted(report.documentId));
  if (readBack.outputHash !== verified.outputHash) throw new Error("Committed chunk hash differs from generated chunks");
  const manifest = await verifyChunkManifest(emailId, readBack, { publish: true, ollamaVersion: version });
  const replay = await repository.saveChunks(report.documentId, chunks);
  if (replay.inserted !== 0) throw new Error("Repository replay inserted duplicates");
  const loaded = await embedding.client.running().catch(() => null);
  console.log(JSON.stringify({ ...readBack, ...manifest, persistence, replay, ollama: embedding.client.stats,
    loaded, wallMs: Math.round(performance.now() - start) }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
