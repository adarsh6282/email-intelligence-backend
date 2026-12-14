import { prisma } from "../config/database";
import { access } from "node:fs/promises";
import { chunkingConfig } from "../config/chunking";
import { originalObjectKey, S3_BUCKET } from "../config/s3";
import { doclingConfig } from "../config/docling";
import { artifactPath } from "../config/workspace-profile";
import { DocumentRepository } from "../repositories/document.repository";
import { ExtractionRepository } from "../repositories/extraction.repository";
import { SourceUnitRepository } from "../repositories/source-unit.repository";
import { EmailThreadRepository } from "../repositories/email-thread.repository";
import { ValidationRepository } from "../repositories/validation.repository";
import { ChunkRepository } from "../repositories/chunk.repository";
import { SemanticReconstructionRepository } from "../repositories/semantic-reconstruction.repository";
import { sha256 } from "../utils/financial-v6-evidence";
import type { ValidationReport } from "../types/validation.types";
import { PdfSourceService } from "./pdf-source.service";
import { PdfService } from "./pdf.service";
import { DocumentService } from "./document.service";
import { DoclingService } from "./docling.service";
import { ExtractionService } from "./extraction.service";
import { NormalizationService } from "./normalization.service";
import { ExtractionQualityService } from "./extraction-quality.service";
import { VisualExtractionService } from "./visual-extraction.service";
import { PageRecoveryService } from "./page-recovery.service";
import { PageRenderService } from "./page-render.service";
import { ImagePreprocessingService } from "./image-preprocessing.service";
import { FinancialV6Service } from "./financial-v6.service";
import { EmailThreadService } from "./email-thread.service";
import { ValidationService } from "./validation.service";
import { ChunkingService } from "./chunking.service";
import { missingVisualPages, verifyChunkCoverage, verifyChunkManifest } from "./chunk-verification.service";
import { assertDigest, EmbeddingIndexingService } from "./embedding-indexing.service";
import { EmbeddingService } from "./embedding.service";
import { SemanticReconstructionService } from "./semantic-reconstruction.service";
import type { TableStructure } from "../types/semantic-reconstruction.types";
import type { ChunkInput } from "../types/chunking.types";
import { eligibleRecovery } from "./supplemental-evidence";

interface PipelineDocument { id: string; sourceSha256: string; totalPages: number }
export interface SupplementalPageOptions {
  maxRecoveryPages: number;
  maxVisualPages: number;
  graniteRetry?: { pages: ReadonlySet<number>; confirmedFromLogs: boolean };
}

export class PipelineArtifactsService {
  private readonly pdf = new PdfSourceService();
  private readonly docling = new DoclingService();
  private readonly extraction = new ExtractionRepository();
  private readonly indexer = new EmbeddingIndexingService();

  async inspect(emailId: string): Promise<PipelineDocument> {
    const attachments = await prisma.attachment.findMany({ where: { emailId, OR: [
      { mediaType: "application/pdf" }, { filename: { endsWith: ".pdf", mode: "insensitive" } },
    ] }, take: 2, include: { file: true, document: { include: { pages: { orderBy: { pageNumber: "asc" } } } } } });
    if (attachments.length !== 1) throw new Error("Exactly one PDF attachment is required");
    const attachment = attachments[0];
    const latest = async (fileId: string) => prisma.scanReceipt.findFirst({ where: { fileId }, orderBy: { createdAt: "desc" } });
    const email = await prisma.email.findUniqueOrThrow({ where: { id: emailId }, include: { file: true } });
    for (const file of [email.file, attachment.file]) {
      const receipt = await latest(file.id);
      if (receipt?.outcome !== "CLEAN" || receipt.scannedHash !== file.sha256) throw new Error("Missing matching clean scan receipt");
      const key = file.id === email.fileId ? "emails/" + file.sha256 + ".eml" : "attachments/" + file.sha256 + ".bin";
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.localKey !== key || file.s3Bucket !== S3_BUCKET ||
          file.s3Key !== originalObjectKey(key) || !file.s3Version || file.s3Version === "null") {
        throw new Error("Storage does not identify a versioned and scanned file");
      }
    }
    const checkpoint = attachment.document;
    if (checkpoint && checkpoint.sourceSha256 !== attachment.file.sha256) throw new Error("Stored PDF source identity conflicts");
    if (checkpoint?.inspectionStatus === "COMPLETE") {
      if (!checkpoint.totalPages || checkpoint.pages.length !== checkpoint.totalPages ||
          checkpoint.pages.some((page, index) => page.pageNumber !== index + 1 || page.inspectionStatus !== "ENUMERATED")) {
        throw new Error("Committed PDF inspection conflicts with page coverage");
      }
      return checkpoint;
    }
    const service = new DocumentService(this.pdf, new PdfService(), new DocumentRepository());
    const inspected = await service.inspectDocument(emailId);
    if (inspected.inspectionStatus !== "COMPLETE" || inspected.persistedPages !== inspected.totalPages) {
      throw new Error("PDF inspection is incomplete");
    }
    return { id: inspected.documentId, sourceSha256: attachment.file.sha256, totalPages: inspected.totalPages };
  }

  async extract(emailId: string, document: PipelineDocument, signal: AbortSignal) {
    const progress = await this.extraction.getProgress(document.id);
    const batches = await prisma.extractionBatch.findMany({ where: { documentId: document.id },
      orderBy: { startPage: "asc" }, select: { id: true, startPage: true, endPage: true, status: true, rawSha256: true } });
    if (progress.complete) {
      let nextPage = 1;
      for (const batch of batches) {
        signal.throwIfAborted();
        if (batch.startPage !== nextPage || batch.endPage < batch.startPage) throw new Error("Conflicting committed batch ranges");
        await this.extraction.verifyBatch(batch.id);
        nextPage = batch.endPage + 1;
      }
      if (nextPage !== document.totalPages + 1) throw new Error("Missing physical page coverage");
      return;
    }
    // A PROCESSING batch can only be reset by the holder of the email pipeline lease.
    for (const batch of batches.filter(batch => batch.status === "PROCESSING")) {
      if (batch.rawSha256) throw new Error("Interrupted batch contains conflicting committed data");
      await this.extraction.failBatch(batch.id, "Interrupted extraction");
    }
    const result = await new ExtractionService(this.pdf, this.docling, this.extraction).extractDocument(emailId, undefined, signal);
    if (!result.complete || result.documentId !== document.id || result.extractedPages !== document.totalPages) {
      throw new Error("Primary extraction is incomplete");
    }
  }

  async normalize(document: PipelineDocument, signal: AbortSignal) {
    const batches = await prisma.extractionBatch.findMany({ where: { documentId: document.id }, orderBy: { startPage: "asc" } });
    const normalizer = new NormalizationService();
    const units = new SourceUnitRepository();
    for (const batch of batches) {
      signal.throwIfAborted();
      await this.extraction.verifyBatch(batch.id);
      if (!batch.rawJson || !batch.rawSha256 || sha256(batch.rawJson) !== batch.rawSha256) throw new Error("Invalid raw extraction checkpoint");
      if (batch.normalizationVersion && batch.normalizationVersion !== "normalization-v1") throw new Error("Conflicting normalization revision");
      const expected = normalizer.normalizeBatch(batch.id, batch.rawJson, batch.startPage, batch.endPage);
      if (batch.normalizedAt && batch.normalizationVersion) await units.verifyCommitted(batch.id, expected);
      else await units.saveUnits(batch.id, batch.rawSha256, expected);
    }
  }

  async quality(emailId: string, document: PipelineDocument) {
    const result = await new ExtractionQualityService().assessDocument(emailId);
    if (result.documentId !== document.id || result.checkedPages !== document.totalPages) throw new Error("Incomplete extraction quality assessment");
  }

  async visualsAndRecovery(emailId: string, document: PipelineDocument, signal: AbortSignal,
    options?: SupplementalPageOptions) {
    const graniteRetry = options?.graniteRetry;
    const visualEnabled = Boolean(options) || process.env.PIPELINE_VISUAL_EXTRACTION === "true";
    const recoveryEnabled = !graniteRetry && (Boolean(options) || process.env.PIPELINE_PAGE_RECOVERY === "true");
    if (!visualEnabled && !recoveryEnabled) return;
    const pages = await prisma.documentPage.findMany({ where: { documentId: document.id }, orderBy: { pageNumber: "asc" },
      select: { id: true, pageNumber: true, qualityReport: true, extractionBatch: { select: { rawSha256: true } } } });
    const picturePages = new Set((await prisma.sourceUnit.findMany({ where: { type: "PICTURE", batch: { documentId: document.id } },
      select: { pageNumbers: true } })).flatMap(unit => unit.pageNumbers));
    if (options && (graniteRetry?.pages.size ?? picturePages.size) > options.maxVisualPages) {
      throw new Error(`Visual coverage exceeds the bound of ${options.maxVisualPages} pages`);
    }
    for (const pageNumber of graniteRetry?.pages ?? []) {
      if (!picturePages.has(pageNumber)) console.warn(`Skipped physical page ${pageNumber}. Primary extraction recorded no picture.`);
    }
    let verifiedPdf: ReturnType<PdfSourceService["getPdf"]> | undefined;
    const pdf: PdfSourceService = options ? { getPdf: async requestedEmail => {
      if (requestedEmail !== emailId) throw new Error("Supplemental PDF is outside the requested email");
      return verifiedPdf ??= this.pdf.getPdf(emailId);
    } } : this.pdf;
    const visual = new VisualExtractionService(pdf, this.docling);
    const recovery = new PageRecoveryService(pdf, new PageRenderService(), new ImagePreprocessingService(), this.docling);
    const recoveryPages = new Set(pages.filter(page => eligibleRecovery(
      (page.qualityReport as { reasons?: string[] } | null)?.reasons)).map(page => page.pageNumber));
    if (recoveryEnabled && options && recoveryPages.size > options.maxRecoveryPages) {
      throw new Error(`Recovery would exceed its bound of ${options.maxRecoveryPages} pages (${recoveryPages.size} eligible)`);
    }
    for (const page of pages) {
      signal.throwIfAborted();
      if (visualEnabled && picturePages.has(page.pageNumber) && (!graniteRetry || graniteRetry.pages.has(page.pageNumber))) {
        const where = { pageId: page.id, modelPreset: doclingConfig.chartPreset, revision: doclingConfig.visualRevision };
        const existing = await prisma.pageVisualExtraction.findMany({ where: { ...where, status: "COMPLETE" } });
        if (existing.length) {
          if (existing.length !== 1 || existing.some(row => !row.rawJson || sha256(row.rawJson) !== row.rawSha256 ||
              row.sourceSha256 !== document.sourceSha256 || row.primarySha256 !== page.extractionBatch?.rawSha256 ||
              (options && row.pictureCount < 1))) {
            throw new Error("Conflicting visual checkpoint");
          }
        } else {
          const result = await visual.extractPage(emailId, page.pageNumber, signal, {
            requirePictures: Boolean(options), graniteRetry,
          });
          if (result.status === "FAILED") {
            console.warn(`Visual extraction failed for physical page ${page.pageNumber} after ${result.attempts} attempt(s). Review required.`);
          }
          if (graniteRetry && result.status === "SKIPPED") console.warn(`Skipped physical page ${page.pageNumber}. ${result.reason}`);
        }
      }
      signal.throwIfAborted();
      if (recoveryEnabled && recoveryPages.has(page.pageNumber)) {
        const where = { pageId: page.id, ...(options ? { rotation: 0 } : {}), metadata: { path: ["version"], equals: "recovery-v1" } };
        const existing = await prisma.pageRecovery.findMany({ where: { ...where, status: "COMPLETE" } });
        if (existing.length) {
          for (const row of existing) {
            const meta = row.metadata as { sourceSha256?: string; primaryExtractionHash?: string; physicalPageNumber?: number };
            if (!row.rawJson || sha256(row.rawJson) !== row.rawSha256 || sha256(row.imageBytes) !== row.imageSha256 ||
                meta.sourceSha256 !== document.sourceSha256 || meta.primaryExtractionHash !== page.extractionBatch?.rawSha256 ||
                meta.physicalPageNumber !== page.pageNumber) throw new Error("Conflicting recovery checkpoint");
          }
        } else {
          await prisma.pageRecovery.updateMany({ where: { ...where, status: "PROCESSING" }, data: { status: "FAILED", error: "Interrupted recovery" } });
          await recovery.recoverPage(emailId, page.pageNumber, 0, false, signal);
        }
      }
    }
  }

  async financial(emailId: string) {
    const financial = new FinancialV6Service();
    if (!await financial.hasManifest(emailId)) {
      const document = await prisma.document.findFirstOrThrow({ where: { attachment: { emailId } },
        select: { id: true, totalPages: true } });
      const units = await prisma.sourceUnit.findMany({ where: { type: { in: ["TABLE", "TABLE_CELL"] },
        batch: { documentId: document.id, status: "COMPLETE", normalizationVersion: "normalization-v1" } },
        include: { batch: { select: { rawSha256: true } } },
        orderBy: [{ batchId: "asc" }, { readingOrder: "asc" }, { rowStart: "asc" }, { columnStart: "asc" }, { sourceKey: "asc" }] });
      const headers = new Map<string, TableStructure["headers"]>();
      for (const unit of units) {
        if (unit.type !== "TABLE_CELL" || !unit.isColumnHeader) continue;
        if (!unit.parentSourceKey || unit.rowStart === null || unit.columnStart === null || unit.columnEnd === null) {
          throw new Error("Invalid primary table header coordinates");
        }
        const key = JSON.stringify([unit.batchId, unit.parentSourceKey]);
        const cells = headers.get(key) ?? [];
        cells.push({ text: unit.rawText ?? "", rowStart: unit.rowStart, columnStart: unit.columnStart, columnEnd: unit.columnEnd });
        headers.set(key, cells);
      }
      const tables: TableStructure[] = units.filter(unit => unit.type === "TABLE").map(unit => {
        const data = JSON.parse(unit.rawJson).data as { num_rows?: number; num_cols?: number } | undefined;
        if (!unit.batch.rawSha256 || !data || !Number.isSafeInteger(data.num_rows) || !Number.isSafeInteger(data.num_cols) ||
            data.num_rows! < 1 || data.num_cols! < 1) throw new Error("Invalid primary table dimensions");
        return { id: unit.id, batchId: unit.batchId, batchHash: unit.batch.rawSha256, pageNumbers: unit.pageNumbers,
          readingOrder: unit.readingOrder, rowCount: data.num_rows!, columnCount: data.num_cols!,
          headers: headers.get(JSON.stringify([unit.batchId, unit.sourceKey])) ?? [] };
      });
      const result = new SemanticReconstructionService().detectContinuations(document.id, tables, document.totalPages);
      await new SemanticReconstructionRepository().saveContinuations(result.candidates);
    }
    await financial.persist(emailId, { fromSources: true });
  }

  async thread(emailId: string) {
    const email = await prisma.email.findUniqueOrThrow({ where: { id: emailId },
      select: { id: true, subject: true, sender: true, sentAt: true, bodyText: true } });
    if (!email.bodyText?.trim()) throw new Error("No plain-text email available for reconstruction");
    const segments = new EmailThreadService().extractThread({ ...email, bodyText: email.bodyText });
    await new EmailThreadRepository().saveSegments(emailId, segments);
  }

  async validate(emailId: string, document: PipelineDocument) {
    const report = await new ValidationService().validateDocument(emailId);
    if (report.documentId !== document.id || report.sourceSha256 !== document.sourceSha256) throw new Error("Validation scope changed");
    const latest = await prisma.validationRun.findFirst({ where: { documentId: document.id, revision: report.revision },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    if (latest && sha256(latest.reportJson) !== latest.reportSha256) throw new Error("Committed validation report hash mismatch");
    if (latest?.reportSha256 !== sha256(JSON.stringify(report))) await new ValidationRepository().saveReport(report);
    return report;
  }

  async chunks(emailId: string, report: ValidationReport, signal: AbortSignal, primaryChunks?: ChunkInput[]) {
    const chunks = new ChunkRepository();
    const revision = report.chunkRevision ?? chunkingConfig.revision;
    const committed = await chunks.readCommitted(report.documentId, revision);
    if (committed.length) {
      const verified = await verifyChunkCoverage(emailId, report, committed);
      try { await verifyChunkManifest(emailId, verified); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        signal.throwIfAborted();
        await verifyChunkManifest(emailId, verified, { publish: true, ollamaVersion: "unrecorded-at-commit" });
      }
      return;
    }
    try {
      await access(artifactPath("chunks", revision, emailId, "manifest.json"));
      throw new Error("Chunk manifest exists without its committed rows");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const embedding = new EmbeddingService();
    const identity = await embedding.identity(signal);
    const { version } = await embedding.client.version(signal);
    const generated = await new ChunkingService(embedding).createChunks(emailId, { missingVisualPages: missingVisualPages(report), signal,
      report, primaryChunks });
    await assertDigest(embedding.client, identity.model, identity.digest, signal);
    const expected = await verifyChunkCoverage(emailId, report, generated);
    signal.throwIfAborted();
    await chunks.saveChunks(report.documentId, generated, revision);
    const stored = await verifyChunkCoverage(emailId, report, await chunks.readCommitted(report.documentId, revision));
    if (stored.outputHash !== expected.outputHash) throw new Error("Persisted chunk revision differs");
    await verifyChunkManifest(emailId, stored, { publish: true, ollamaVersion: version });
  }

  async embed(emailId: string, signal: AbortSignal) {
    return this.indexer.run(emailId, { verifyOnly: false, batchSize: 8, signal });
  }

  async verifyIndex(emailId: string, signal: AbortSignal) {
    return this.indexer.run(emailId, { verifyOnly: true, batchSize: 8, signal });
  }
}
