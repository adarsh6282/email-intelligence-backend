import { describe, expect, it, vi } from "vitest";
import { chunkingConfig, supplementalChunkRevision } from "../src/config/chunking";
import { AnswerReadinessService } from "../src/services/answer-readiness.service";
import type { EmbeddingIndexingService } from "../src/services/embedding-indexing.service";

vi.mock("../src/config/database", () => ({ prisma: {} }));

type Audit = Awaited<ReturnType<EmbeddingIndexingService["run"]>>;
const emailId = "a1000000-0000-4000-8000-000000000001";
const docId = "a1000000-0000-4000-8000-000000000002";
const verified = { documentId: docId, revision: chunkingConfig.revision, generated: 0, inserted: 0,
  manifestPath: "manifest.json", coverage: { complete: true, eligible: 8, verified: 8 } } as Audit;

function setup() {
  const candidate = vi.fn<() => Promise<{ job: { queueJobId: string; status: string }; documentId: string | null }>>()
    .mockResolvedValue({ job: { queueJobId: "job", status: "STORED" }, documentId: docId });
  const markReady = vi.fn().mockResolvedValue(true);
  const run = vi.fn<EmbeddingIndexingService["run"]>().mockResolvedValue(verified);
  return { service: new AnswerReadinessService({ candidate, markReady }, { run }), candidate, markReady, run };
}

describe("answer pipeline handoff", () => {
  it("audits committed artifacts in verify-only mode before promoting the same job", async () => {
    const { service, run, markReady } = setup();
    expect(await service.inspect(emailId, { queueJobId: "job", markReady: true })).toMatchObject({
      status: "READY", documentId: docId, verifiedEmbeddings: 8, marked: true,
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(emailId, { verifyOnly: true, batchSize: 8 });
    expect(markReady).toHaveBeenCalledExactlyOnceWith(emailId, "job", "STORED", docId, chunkingConfig.revision);
  });

  it("accepts a verified supplemental revision for the same document", async () => {
    const { service, run, markReady } = setup();
    const revision = supplementalChunkRevision("a".repeat(64));
    run.mockResolvedValueOnce({ ...verified, revision });
    await expect(service.inspect(emailId, { markReady: true })).resolves.toMatchObject({ status: "READY", chunkRevision: revision });
    expect(markReady).toHaveBeenCalledWith(emailId, "job", "STORED", docId, revision);
  });

  it("leaves missing artifacts pending and skips unsafe or unrelated jobs", async () => {
    const { service, run, candidate, markReady } = setup();
    expect(await service.inspect(emailId, { queueJobId: "other", markReady: true })).toMatchObject({ status: "NOT_ELIGIBLE" });
    candidate.mockResolvedValueOnce({ job: { queueJobId: "job", status: "INFECTED" }, documentId: docId });
    expect(await service.inspect(emailId)).toMatchObject({ status: "NOT_ELIGIBLE" });
    candidate.mockResolvedValueOnce({ job: { queueJobId: "job", status: "SCANNED_CLEAN" }, documentId: null });
    expect(await service.inspect(emailId)).toMatchObject({ status: "PENDING", reason: "PREPARED_DOCUMENT_AND_CHUNKS_REQUIRED" });
    expect(run).not.toHaveBeenCalled();
    expect(markReady).not.toHaveBeenCalled();
  });

  it("does not promote incomplete or mismatched revisions and keeps diagnostics read-only by default", async () => {
    const { service, run, markReady } = setup();
    run.mockResolvedValueOnce({ ...verified, coverage: { ...verified.coverage, verified: 7, complete: false } });
    expect(await service.inspect(emailId, { markReady: true })).toMatchObject({ status: "PENDING" });
    run.mockResolvedValueOnce({ ...verified, revision: "stale" });
    expect(await service.inspect(emailId, { markReady: true })).toMatchObject({ status: "BLOCKED" });
    expect(await service.inspect(emailId)).toMatchObject({ status: "READY", marked: false });
    expect(markReady).not.toHaveBeenCalled();
  });

  it("rejects a concurrent job status change instead of reporting a successful transition", async () => {
    const { service, markReady } = setup();
    markReady.mockResolvedValue(false);
    expect(await service.inspect(emailId, { markReady: true })).toEqual({ status: "BLOCKED", reason: "PROCESSING_JOB_CHANGED" });
  });
});
