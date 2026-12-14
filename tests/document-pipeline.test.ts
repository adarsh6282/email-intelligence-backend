import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { chunkingConfig } from "../src/config/chunking";
import { prepareDocument, withPipelineLease } from "../src/services/document-pipeline.service";
import { PipelineArtifactsService } from "../src/services/pipeline-artifacts.service";
import { ExtractionRepository } from "../src/repositories/extraction.repository";
import { ExtractionService } from "../src/services/extraction.service";
import { deriveSourceBaseline, SOURCE_BASELINE } from "../src/services/financial-source-baseline";
import { FinancialV6CorrectionService } from "../src/services/financial-v6-correction.service";
import { createEmailPipelineController } from "../src/controllers/email-pipeline.controller";
import { maxUploadBytes } from "../src/middlewares/upload.middleware";
import { workspaceProfile } from "../src/config/workspace-profile";
import { safeProcessingError } from "../src/repositories/email-pipeline.repository";
import type { ValidationReport } from "../src/types/validation.types";
import type { EvidenceUnit } from "../src/utils/financial-v6-evidence";

const mocks = vi.hoisted(() => ({ connect: vi.fn(), end: vi.fn(), query: vi.fn(), batches: vi.fn() }));
vi.mock("pg", () => ({ Client: class {
  connect = mocks.connect;
  end = mocks.end;
  query = mocks.query;
  on() { return this; }
} }));
vi.mock("../src/config/database", () => ({ prisma: { extractionBatch: { findMany: mocks.batches } } }));

const emailId = "a1000000-0000-4000-8000-000000000001";
const document = { id: "a1000000-0000-4000-8000-000000000002", sourceSha256: "hash", totalPages: 2 };
const report = { retrievalEligible: true, financialRevision: "financial-v6", documentId: document.id } as ValidationReport;
const audit = { documentId: document.id, revision: chunkingConfig.revision, manifestPath: "manifest.json",
  coverage: { complete: true, verified: 5, eligible: 5 }, chunkOutputHash: "chunks", outputHash: "vectors" } as
  Awaited<ReturnType<PipelineArtifactsService["verifyIndex"]>>;

function fixture() {
  const order: string[] = [];
  function stage<T>(name: string, value: T) {
    return vi.fn(async (..._args: unknown[]) => { order.push(name); return value; });
  }
  const stages = {
    inspect: stage("inspect", document), extract: stage("extract", undefined), normalize: stage("normalize", undefined),
    quality: stage("quality", undefined), visualsAndRecovery: stage("visualsAndRecovery", undefined),
    financial: stage("financial", undefined), thread: stage("thread", undefined), validate: stage("validate", report),
    chunks: stage("chunks", undefined), embed: stage("embed", audit), verifyIndex: stage("verifyIndex", audit),
  };
  const checkpoint = vi.fn(async (name: string) => { order.push(name); });
  return { stages, checkpoint, order, signal: new AbortController().signal };
}

describe("automated preparation", () => {
  it("preserves stage order and transitions to READY only after committed index verification", async () => {
    const { stages, checkpoint, order, signal } = fixture();
    await expect(prepareDocument(emailId, stages, checkpoint, signal)).resolves.toMatchObject({ status: "READY", indexedChunks: 5 });
    expect(order).toEqual(["EXTRACTING", "inspect", "extract", "CLEANING", "normalize", "quality", "visualsAndRecovery",
      "financial", "thread", "VALIDATING", "validate", "CHUNKING", "chunks", "EMBEDDING", "embed", "INDEXING", "verifyIndex", "READY"]);
  });

  it("stops on a blocked validation report, an embedding outage or incomplete read-back", async () => {
    const blocked = fixture();
    blocked.stages.validate.mockResolvedValue({ ...report, retrievalEligible: false });
    await expect(prepareDocument(emailId, blocked.stages, blocked.checkpoint, blocked.signal)).rejects.toThrow("validation");
    expect(blocked.stages.chunks).not.toHaveBeenCalled();
    const outage = fixture();
    outage.stages.embed.mockRejectedValue(new Error("Ollama unavailable"));
    await expect(prepareDocument(emailId, outage.stages, outage.checkpoint, outage.signal)).rejects.toThrow("Ollama");
    expect(outage.checkpoint).not.toHaveBeenCalledWith("READY");
    const incomplete = fixture();
    incomplete.stages.verifyIndex.mockResolvedValue({ ...audit, coverage: { ...audit.coverage, verified: 4 } });
    await expect(prepareDocument(emailId, incomplete.stages, incomplete.checkpoint, incomplete.signal)).rejects.toThrow("index");
    expect(incomplete.checkpoint).not.toHaveBeenCalledWith("READY");
  });

  it("prevents concurrent execution and releases the lease after a worker error", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ locked: false }] }).mockResolvedValueOnce({ rows: [{ locked: true }] });
    const work = vi.fn().mockRejectedValue(new Error("worker stopped"));
    await expect(withPipelineLease(emailId, undefined, work)).rejects.toThrow("active worker");
    expect(work).not.toHaveBeenCalled();
    await expect(withPipelineLease(emailId, undefined, work)).rejects.toThrow("worker stopped");
    expect(work).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });

  it("verifies completed extraction and resumes abandoned batches without calling Docling again for the checkpoint", async () => {
    const progress = { complete: true, totalBatches: 1, completedBatches: 1, failedBatches: 0, extractedPages: 2, totalPages: 2 };
    const get = vi.spyOn(ExtractionRepository.prototype, "getProgress").mockResolvedValueOnce(progress)
      .mockResolvedValueOnce({ ...progress, complete: false });
    const verify = vi.spyOn(ExtractionRepository.prototype, "verifyBatch").mockResolvedValue(undefined as never);
    const fail = vi.spyOn(ExtractionRepository.prototype, "failBatch").mockResolvedValue(undefined);
    const extract = vi.spyOn(ExtractionService.prototype, "extractDocument").mockResolvedValue({ ...progress, documentId: document.id });
    const batch = { id: "batch", startPage: 1, endPage: 2, status: "COMPLETE", rawSha256: "hashed" };
    mocks.batches.mockResolvedValueOnce([batch]).mockResolvedValueOnce([{ ...batch, status: "PROCESSING", rawSha256: null }]);
    try {
      const artifacts = new PipelineArtifactsService();
      await artifacts.extract(emailId, document, new AbortController().signal);
      expect(verify).toHaveBeenCalledWith("batch");
      expect(extract).not.toHaveBeenCalled();
      await artifacts.extract(emailId, document, new AbortController().signal);
      expect(fail).toHaveBeenCalledWith("batch", "Interrupted extraction");
      expect(extract).toHaveBeenCalledOnce();
    } finally { get.mockRestore(); verify.mockRestore(); fail.mockRestore(); extract.mockRestore(); }
  });
});

it("derives fresh financial inputs with exact header provenance and no stored V5 rows", () => {
  const base = { type: "TABLE_CELL", parentSourceKey: "table", batchId: "batch", pageNumbers: [1],
    batch: { documentId: document.id, rawSha256: "extraction" }, label: "cell", needsReview: false, reviewReasons: [] } as const;
  function cell(id: string, rawText: string, rowStart: number, columnStart: number, header: "column" | "row" | null): EvidenceUnit {
    return { ...base, pageNumbers: [1], reviewReasons: [], sourceKey: id, id, rawText, rowStart, columnStart,
      rowEnd: rowStart + 1, columnEnd: columnStart + 1, isColumnHeader: header === "column", isRowHeader: header === "row" };
  }
  const peers = [
    cell("units", "In £m", 0, 0, "column"), cell("year", "2024-25", 0, 1, "column"),
    cell("metric", "Operating costs", 1, 0, "row"), cell("amount", "(12)", 1, 1, null),
  ];
  const [parent] = deriveSourceBaseline(peers);
  expect(parent).toMatchObject({ revision: SOURCE_BASELINE, sourceUnitId: "amount", currency: "GBP", scale: "1000000",
    numericValue: "-12", headerUnitIds: ["metric", "year"], contextUnitIds: ["units"] });
  expect(new FinancialV6CorrectionService().derive(parent, peers[3], peers, [], [], false).record).toMatchObject({
    revision: "financial-v6", rawValue: "(12)", currency: "GBP", scale: "1000000", scaledValue: "-12000000",
  });
  expect(deriveSourceBaseline([{ ...peers[0], type: "TEXT" }])).toEqual([]);
});

it("serves committed status fields and exposes only safe errors", async () => {
  const status = vi.fn().mockResolvedValue({ emailId, status: "EMBEDDING", totalPages: 2, extractedPages: 2,
    normalizedBatches: 1, generatedChunks: 10, indexedChunks: 3, validationStatus: "REVIEW_REQUIRED", retrievalEligible: false });
  const controller = createEmailPipelineController({ status, list: vi.fn(), details: vi.fn(), pdfAttachment: vi.fn(), source: vi.fn(), thread: vi.fn() },
    { getPdf: vi.fn() });
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
  await controller.status({ params: { emailId } } as unknown as Request, res, vi.fn());
  expect(status).toHaveBeenCalledWith(emailId);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
    indexedChunks: 3, validationStatus: "REVIEW_REQUIRED", retrievalEligible: false,
  }) }));
  expect(safeProcessingError("FAILED", "password and private S3 URI")).toEqual({
    code: "PROCESSING_FAILED", message: "Processing could not complete.",
  });
});

it("exposes the configured upload limit and email detail metadata", async () => {
  const list = vi.fn().mockResolvedValue({ emails: [{ id: emailId }], nextOffset: null });
  const metadata = { id: emailId, recipients: "operator@example.test", bodyText: "Plain-text content", attachments: [] };
  const details = vi.fn().mockResolvedValue(metadata);
  const controller = createEmailPipelineController({ list, details, status: vi.fn(), pdfAttachment: vi.fn(),
    source: vi.fn(), thread: vi.fn() }, { getPdf: vi.fn() });
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;
  await controller.list({ query: { limit: "12", offset: "4" } } as unknown as Request, res, vi.fn());
  expect(list).toHaveBeenCalledWith(12, 4);
  expect(res.json).toHaveBeenCalledWith({ success: true, data: { emails: [{ id: emailId }], nextOffset: null, maxUploadBytes, workspaceProfile } });
  await controller.details({ params: { emailId } } as unknown as Request, res, vi.fn());
  expect(details).toHaveBeenCalledWith(emailId);
  expect(res.json).toHaveBeenCalledWith({ success: true, data: metadata });
});

it("serves protected PDF bytes only when the requested attachment and hash match", async () => {
  const attachmentId = "a1000000-0000-4000-8000-000000000003";
  const pdfAttachment = vi.fn().mockResolvedValue({ sourceSha256: "expected" });
  const bytes = Buffer.from("%PDF-");
  const getPdf = vi.fn()
    .mockResolvedValueOnce({ attachmentId, sha256: "unexpected", bytes })
    .mockResolvedValueOnce({ attachmentId, sha256: "expected", bytes });
  const controller = createEmailPipelineController({ list: vi.fn(), details: vi.fn(), status: vi.fn(), pdfAttachment,
    source: vi.fn(), thread: vi.fn() }, { getPdf });
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis(), set: vi.fn(), send: vi.fn() } as unknown as Response;
  const req = { params: { emailId, attachmentId } } as unknown as Request;
  await controller.pdf(req, res, vi.fn());
  expect(pdfAttachment).toHaveBeenCalledWith(emailId, attachmentId);
  expect(res.status).toHaveBeenCalledWith(404);
  expect(res.send).not.toHaveBeenCalled();
  await controller.pdf(req, res, vi.fn());
  expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ "Content-Type": "application/pdf" }));
  expect(res.send).toHaveBeenCalledWith(bytes);
});
