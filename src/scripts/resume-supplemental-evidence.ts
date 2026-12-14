import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { chunkingConfig, supplementalCheckpoint } from "../config/chunking";
import { prisma } from "../config/database";
import { artifactPath } from "../config/workspace-profile";
import { ChunkRepository } from "../repositories/chunk.repository";
import { EmbeddingRepository } from "../repositories/embedding.repository";
import { ValidationRepository } from "../repositories/validation.repository";
import { missingVisualPages } from "../services/chunk-verification.service";
import { withPipelineLease } from "../services/document-pipeline.service";
import { EmbeddingIndexingService } from "../services/embedding-indexing.service";
import { PipelineArtifactsService, type SupplementalPageOptions } from "../services/pipeline-artifacts.service";
import { ValidationService } from "../services/validation.service";
import { answerIdSchema } from "../types/answer.types";
import type { ValidationReport } from "../types/validation.types";
import { validateChunkIdentity } from "../utils/chunk-integrity";
import { canonical, sha256 } from "../utils/financial-v6-evidence";
import { auditEmbeddingRows, storageModel } from "../utils/embedding-integrity";

function positive(value: string | undefined, flag: string) {
  if (!value || !/^\d{1,5}$/.test(value) || Number(value) < 1) throw new Error(`Supply a positive --${flag}`);
  return Number(value);
}

async function run(emailId: string, expectedPages: number, expectedBatches: number,
  limits: SupplementalPageOptions, signal: AbortSignal) {
  const job = await prisma.processingJob.findUniqueOrThrow({ where: { emailId } });
  if (job.status !== "READY" && !(job.status === "INDEXING" && job.error === supplementalCheckpoint)) {
    throw new Error("Expected a READY email or an interrupted supplemental evidence run");
  }
  const documents = await prisma.document.findMany({ where: { attachment: { emailId } }, take: 2,
    select: { id: true, inspectionStatus: true, totalPages: true } });
  const prepared = documents[0];
  if (documents.length !== 1 || prepared?.inspectionStatus !== "COMPLETE" || prepared.totalPages !== expectedPages) {
    throw new Error("Expected an already inspected PDF with the specified page count");
  }
  const artifacts = new PipelineArtifactsService();
  const document = await artifacts.inspect(emailId);
  const validation = new ValidationService();
  function checkPrimary(report: ValidationReport) {
    if (report.documentId !== document.id || document.id !== prepared.id || report.sourceSha256 !== document.sourceSha256 ||
        report.totalPages !== expectedPages || report.checkedPages !== expectedPages || report.totalBatches !== expectedBatches ||
        report.normalizedBatches !== expectedBatches || !report.retrievalEligible || !report.financialRevision) {
      throw new Error("Committed primary extraction, normalization, or validation failed verification");
    }
  }
  const before = await validation.validateDocument(emailId, { supplemental: true });
  checkPrimary(before);
  const primary = await new ChunkRepository().readCommitted(document.id);
  const seed = JSON.parse(await readFile(artifactPath("chunks", chunkingConfig.revision, emailId, "manifest.json"), "utf8"));
  if (!primary.length || seed.documentId !== document.id || seed.sourceSha256 !== document.sourceSha256 ||
      seed.revision !== chunkingConfig.revision || seed.outputHash !== sha256(canonical(primary))) {
    throw new Error("Primary chunk seed does not match its immutable manifest");
  }
  for (const [index, chunk] of primary.entries()) {
    validateChunkIdentity(chunk, document.id);
    if (chunk.ordinal !== index + 1) throw new Error("Primary chunk ordinal coverage is incomplete");
  }
  const vectors = new EmbeddingRepository();
  const primaryScope = { emailId, documentId: document.id, revision: chunkingConfig.revision };
  const primaryIndex = JSON.parse(await readFile(artifactPath("embeddings", chunkingConfig.revision, emailId, "manifest.json"), "utf8"));
  const primaryModel = storageModel(seed.embedding.model, seed.embedding.digest);
  const [eligible, rows] = await Promise.all([vectors.listChunks(primaryScope), vectors.readRows(primaryScope)]);
  const audited = auditEmbeddingRows(eligible, rows, primaryModel);
  if (eligible.length !== primary.length || !audited.complete || primaryIndex.documentId !== document.id ||
      primaryIndex.emailId !== emailId || primaryIndex.chunkOutputHash !== seed.outputHash || primaryIndex.model !== primaryModel ||
      primaryIndex.outputHash !== sha256(canonical([...audited.verified].sort(([a], [b]) => a.localeCompare(b))))) {
    throw new Error("Primary embeddings do not match the immutable index manifest");
  }
  signal.throwIfAborted();
  const identity = { id: job.id, emailId, queueJobId: job.queueJobId };
  const checkpoint = await prisma.processingJob.updateMany({ where: { ...identity, status: job.status, error: job.error },
    data: { status: "INDEXING", error: supplementalCheckpoint } });
  if (checkpoint.count !== 1) throw new Error("Processing job changed before supplemental preparation");

  console.log(`Verified ${expectedPages} primary pages and ${expectedBatches} batches. ${missingVisualPages(before).length} visual pages missing.`);
  await artifacts.visualsAndRecovery(emailId, document, signal, limits);
  const report = await validation.validateDocument(emailId, { supplemental: true });
  checkPrimary(report);
  if (!report.chunkRevision) throw new Error("Supplemental validation did not produce a chunk revision");
  if (limits.graniteRetry && job.status === "READY" && report.chunkRevision === before.chunkRevision) {
    signal.throwIfAborted();
    const restored = await prisma.processingJob.updateMany({ where: { ...identity, status: "INDEXING", error: supplementalCheckpoint },
      data: { status: "READY", error: null } });
    if (restored.count !== 1) throw new Error("Processing job changed after the visual retry");
    return { status: "READY", emailId, documentId: document.id, visualEvidenceChanged: false,
      missingVisualPages: missingVisualPages(report), generatedEmbeddings: 0 };
  }
  await artifacts.chunks(emailId, report, signal, primary);
  const index = new EmbeddingIndexingService();
  const indexed = await index.run(emailId, { batchSize: 8, verifyOnly: false, stagedReport: report, reusePrimary: true, signal });
  const verified = await index.run(emailId, { batchSize: 8, verifyOnly: true, stagedReport: report, signal });
  if (!verified.manifestPath || !verified.coverage.complete || !verified.coverage.verified ||
      verified.documentId !== report.documentId || verified.revision !== report.chunkRevision ||
      verified.chunkOutputHash !== indexed.chunkOutputHash || verified.outputHash !== indexed.outputHash) {
    throw new Error("Supplemental embedding read-back did not match the staged revision");
  }
  const rechecked = await validation.validateDocument(emailId, { supplemental: true });
  if (canonical(rechecked) !== canonical(report)) throw new Error("Supplemental evidence changed before activation");
  const validationReport = await prisma.$transaction(async tx => {
    signal.throwIfAborted();
    const latest = await tx.validationRun.findFirst({ where: { documentId: document.id, revision: report.revision },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const saved = latest?.reportSha256 === sha256(JSON.stringify(report))
      ? { id: latest.id, sha256: latest.reportSha256 } : await new ValidationRepository().saveReport(report, tx);
    const updated = await tx.processingJob.updateMany({ where: { ...identity, status: "INDEXING", error: supplementalCheckpoint },
      data: { status: "READY", error: null } });
    if (updated.count !== 1) throw new Error("Processing job changed before activation");
    signal.throwIfAborted();
    return saved;
  });
  return { status: "READY", emailId, documentId: document.id, primaryPagesVerified: expectedPages, primaryBatchesVerified: expectedBatches,
    missingVisualPages: missingVisualPages(report), acceptedRecoveryPages: report.recoveryEvidence?.map(item => item.page),
    rejectedRecovery: report.issues.filter(issue => issue.code === "OCR_RECOVERY_NOT_ACCEPTED"),
    chunkRevision: report.chunkRevision, reusedEmbeddings: indexed.reused, generatedEmbeddings: indexed.generated,
    indexedChunks: verified.coverage.verified, reviewIssues: report.reviewCount, validationReport };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    "expected-pages": { type: "string" }, "expected-batches": { type: "string" },
    "max-visual-pages": { type: "string" }, "max-recovery-pages": { type: "string" },
    "retry-granite-init-pages": { type: "string" }, "confirm-granite-init-from-logs": { type: "boolean" },
  } });
  if (positionals.length !== 1) throw new Error("Supply one email UUID");
  const emailId = answerIdSchema.parse(positionals[0]);
  const pages = positive(values["expected-pages"], "expected-pages");
  const batches = positive(values["expected-batches"], "expected-batches");
  const rawRetryPages = values["retry-granite-init-pages"];
  const confirmedFromLogs = Boolean(values["confirm-granite-init-from-logs"]);
  let limits: SupplementalPageOptions;
  if (rawRetryPages !== undefined) {
    const requested = rawRetryPages.split(",").map(page => positive(page.trim(), "retry-granite-init-pages"));
    const retryPages = new Set(requested);
    if (retryPages.size !== requested.length || requested.some(page => page > pages)) {
      throw new Error("Supply distinct retry pages within the expected physical page count");
    }
    if (values["max-recovery-pages"] !== undefined) throw new Error("OCR recovery limits do not apply to a Granite initialization retry");
    const maxVisualPages = positive(values["max-visual-pages"] ?? String(requested.length), "max-visual-pages");
    if (requested.length > maxVisualPages) throw new Error("Selected retry pages exceed --max-visual-pages");
    limits = { maxVisualPages, maxRecoveryPages: 0, graniteRetry: { pages: retryPages, confirmedFromLogs } };
  } else {
    if (confirmedFromLogs) throw new Error("--confirm-granite-init-from-logs requires --retry-granite-init-pages");
    limits = { maxVisualPages: positive(values["max-visual-pages"], "max-visual-pages"),
      maxRecoveryPages: positive(values["max-recovery-pages"], "max-recovery-pages") };
  }
  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  const result = await withPipelineLease(emailId, shutdown.signal, signal => run(emailId, pages, batches, limits, signal));
  console.log(JSON.stringify(result, null, 2));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "Supplemental evidence resume failed");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
