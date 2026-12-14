import { prisma } from "../config/database";
import { chunkingConfig, supplementalCheckpoint } from "../config/chunking";
import { committedChunkRevision } from "../services/supplemental-evidence";
import { sha256 } from "../utils/financial-v6-evidence";
import type { EmailDetails, EmailListItem, ProcessingProgress } from "../types/email-pipeline.types";

const emailFields = {
  id: true, originalFilename: true, subject: true, sender: true, sentAt: true, createdAt: true,
  job: { select: { status: true } },
} as const;

export function safeProcessingError(status: string, error: string | null): ProcessingProgress["error"] {
  if (error === supplementalCheckpoint && status === "INDEXING") return null;
  if (status === "INFECTED") return { code: "MALWARE_DETECTED", message: "The email or an attachment was blocked." };
  if (status === "SCAN_FAILED") return { code: "SCAN_FAILED", message: "The scanner did not establish that every file was clean." };
  if (error && /^PIPELINE_(CHECKPOINT|EXTRACTING|CLEANING|VALIDATING|CHUNKING|EMBEDDING|INDEXING|READY)_FAILED$/.test(error)) {
    return { code: error, message: "Preparation stopped. Inspect local worker diagnostics before resuming." };
  }
  return status === "FAILED" || error ? { code: "PROCESSING_FAILED", message: "Processing could not complete." } : null;
}

export class EmailPipelineRepository {
  async list(limit: number, offset: number): Promise<{ emails: EmailListItem[]; nextOffset: number | null }> {
    const rows = await prisma.email.findMany({ select: emailFields, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1, skip: offset });
    return { emails: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  }

  details(emailId: string): Promise<EmailDetails | null> {
    return prisma.email.findUnique({ where: { id: emailId }, select: { ...emailFields, recipients: true, bodyText: true, attachments: {
      orderBy: { id: "asc" }, select: { id: true, filename: true, mediaType: true,
        document: { select: { id: true, totalPages: true, filename: true, sourceSha256: true } } },
    } } });
  }

  async pdfAttachment(emailId: string, attachmentId: string) {
    const attachment = await prisma.attachment.findFirst({ where: { id: attachmentId, emailId },
      select: { document: { select: { sourceSha256: true } } } });
    return attachment?.document ?? null;
  }

  async status(emailId: string): Promise<ProcessingProgress | null> {
    const email = await prisma.email.findUnique({ where: { id: emailId }, select: {
      file: { select: { id: true, sha256: true, s3Version: true } }, rawHeaders: true, job: true,
      attachments: { select: { file: { select: { id: true, sha256: true, s3Version: true } },
        document: { select: { id: true, sourceSha256: true, totalPages: true, inspectionStatus: true } } } },
    } });
    if (!email?.job) return null;
    const job = email.job;
    const files = [email.file, ...email.attachments.map(attachment => attachment.file)];
    const receipts = await prisma.scanReceipt.findMany({ where: { fileId: { in: files.map(file => file.id) } },
      orderBy: [{ fileId: "asc" }, { createdAt: "desc" }, { id: "desc" }], distinct: ["fileId"],
      select: { fileId: true, scannedHash: true, outcome: true } });
    const clean = (file: typeof email.file) => receipts.some(receipt => receipt.fileId === file.id &&
      receipt.outcome === "CLEAN" && receipt.scannedHash === file.sha256);
    const documents = email.attachments.flatMap(attachment => attachment.document ? [attachment.document] : []);
    const document = documents.length === 1 ? documents[0] : null;
    const counts = { extractedPages: 0, normalizedBatches: 0, generatedChunks: 0, indexedChunks: 0 };
    const completedStages = ["QUARANTINE"];
    if (clean(email.file)) completedStages.push("EMAIL_SCAN");
    if (email.rawHeaders !== null) completedStages.push("MIME");
    if (email.attachments.length && files.every(clean)) completedStages.push("ATTACHMENT_SCAN");
    if (files.every(file => file.s3Version && file.s3Version !== "null")) completedStages.push("STORAGE");
    let reviewIssueCount: number | null = null;
    let validationStatus: ProcessingProgress["validationStatus"] = null;
    let retrievalEligible = false;
    const totalPages = document?.totalPages ?? 0;
    if (document) {
      const where = { documentId: document.id };
      const report = await prisma.validationRun.findFirst({ where: { ...where, revision: "validation-v6" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      let revision: string | null;
      try { revision = committedChunkRevision(report, document.id, document.sourceSha256); }
      catch { revision = null; }
      const [extracted, batches, normalized, assessed, generated, indexed, thread] = await Promise.all([
        prisma.documentPage.count({ where: { ...where, extractionStatus: "EXTRACTED" } }),
        prisma.extractionBatch.count({ where }),
        prisma.extractionBatch.count({ where: { ...where, status: "COMPLETE", normalizedAt: { not: null }, normalizationVersion: "normalization-v1" } }),
        prisma.documentPage.count({ where: { ...where, qualityCheckedAt: { not: null } } }),
        revision ? prisma.chunk.count({ where: { ...where, revision } }) : 0,
        prisma.$queryRaw<{ count: number }[]>`
          SELECT count(DISTINCT c.id)::int AS count FROM "Chunk" c JOIN "ChunkEmbedding" e ON e."chunkId" = c.id
          WHERE c."documentId" = ${document.id}::uuid AND c.revision = ${revision}
            AND e."taskType" = 'RETRIEVAL_DOCUMENT' AND e.dimensions = ${chunkingConfig.dimensions}
            AND e."contentSha256" = c."contentSha256"
            AND e.model = (c."evidenceJson"::jsonb ->> 'model') || '@sha256:' || (c."evidenceJson"::jsonb ->> 'modelDigest')`,
        prisma.emailThreadSegment.count({ where: { emailId, revision: "thread-v1" } }),
      ]);
      Object.assign(counts, { extractedPages: extracted, normalizedBatches: normalized, generatedChunks: generated, indexedChunks: indexed[0]?.count ?? 0 });
      if (document.inspectionStatus === "COMPLETE") completedStages.push("PDF_INSPECTION");
      if (totalPages && extracted === totalPages) completedStages.push("EXTRACTION");
      if (batches && normalized === batches) completedStages.push("NORMALIZATION");
      if (totalPages && assessed === totalPages) completedStages.push("QUALITY_ASSESSMENT");
      if (report && sha256(report.reportJson) === report.reportSha256) {
        const body = JSON.parse(report.reportJson);
        if (body.documentId === document.id && body.sourceSha256 === document.sourceSha256) {
          reviewIssueCount = report.reviewCount;
          validationStatus = report.status;
          if (body.financialRevision === "financial-v6") completedStages.push("FINANCIAL_V6");
          retrievalEligible = job.status === "READY" && files.every(clean) && body.retrievalEligible === true &&
            report.blockingCount === 0 && totalPages > 0 && extracted === totalPages && batches > 0 && normalized === batches &&
            generated > 0 && generated === counts.indexedChunks;
        }
      }
      if (thread) completedStages.push("EMAIL_THREAD");
      if (reviewIssueCount !== null) completedStages.push("VALIDATION");
      if (generated) completedStages.push("CHUNKING");
      if (retrievalEligible) completedStages.push("INDEX_VERIFIED");
    }
    return { id: job.id, emailId, status: job.status, currentStage: job.status, completedStages, documentId: document?.id ?? null,
      totalPages, ...counts, reviewIssueCount, validationStatus, retrievalEligible, error: safeProcessingError(job.status, job.error),
      createdAt: job.createdAt, updatedAt: job.updatedAt };
  }

  source(emailId: string, sourceId: string) {
    return prisma.sourceUnit.findFirst({ where: { id: sourceId, batch: { status: "COMPLETE", normalizationVersion: "normalization-v1",
      document: { attachment: { emailId } } } }, select: { id: true, type: true, label: true, rawText: true, pageNumbers: true,
      provenanceJson: true, rowStart: true, rowEnd: true, columnStart: true, columnEnd: true, needsReview: true,
      reviewReasons: true, batch: { select: { documentId: true, document: { select: { attachmentId: true } } } } } });
  }

  thread(emailId: string, segmentId: string) {
    return prisma.emailThreadSegment.findFirst({ where: { id: segmentId, emailId, revision: "thread-v1" }, select: {
      id: true, type: true, rawText: true, sender: true, subject: true, sentAt: true, sourceStart: true, sourceEnd: true,
      sourceSha256: true, needsReview: true, reviewReasons: true,
    } });
  }
}
