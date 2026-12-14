import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DoclingService } from "../src/services/docling.service";
import { PipelineArtifactsService } from "../src/services/pipeline-artifacts.service";
import { PdfSourceService } from "../src/services/pdf-source.service";
import { ExtractionRepository } from "../src/repositories/extraction.repository";

type VisualRow = {
  id: string;
  status: string;
  attempts: number;
  error: string | null;
  modelPreset?: string;
  rawJson?: string;
  rawSha256?: string;
};

const { prisma, rows, pages } = vi.hoisted(() => {
  const rows = new Map<string, VisualRow>();
  const pages = [48, 49].map(pageNumber => ({
    id: String(pageNumber), pageNumber, extractionStatus: "EXTRACTED",
    extractionBatch: { id: "batch", status: "COMPLETE", rawSha256: "primary" },
  }));
  return {
    rows, pages,
    prisma: {
      document: { findUniqueOrThrow: async () => ({ id: "doc", sourceSha256: "pdf" }) },
      documentPage: {
        findMany: async () => pages,
        findUniqueOrThrow: async ({ where }: { where: { documentId_pageNumber: { pageNumber: number } } }) =>
          pages.find(page => page.pageNumber === where.documentId_pageNumber.pageNumber),
      },
      sourceUnit: { findMany: async () => [{ pageNumbers: [48, 49] }], count: async () => 1 },
      pageVisualExtraction: {
        findMany: async ({ where }: { where: { pageId: string } }) => {
          const row = rows.get(where.pageId);
          return row?.status === "COMPLETE" ? [{ ...row, sourceSha256: "pdf", primarySha256: "primary", pictureCount: 1 }] : [];
        },
        findUnique: async ({ where }: { where: { pageId_inputKey: { pageId: string } } }) => {
          const row = rows.get(where.pageId_inputKey.pageId);
          return row ? { ...row } : null;
        },
        upsert: async ({ create }: { create: { pageId: string } }) => {
          const row = rows.get(create.pageId) ?? { id: create.pageId, status: "PENDING", attempts: 0, error: null };
          rows.set(row.id, row);
          return { ...row };
        },
        updateMany: async ({ where, data }: {
          where: { id: string; status: string | { in: string[] }; attempts: number; error?: string | null };
          data: Omit<Partial<VisualRow>, "attempts"> & { attempts?: { increment: number } };
        }) => {
          const row = rows.get(where.id);
          const statuses = typeof where.status === "string" ? [where.status] : where.status.in;
          if (!row || row.attempts !== where.attempts || !statuses.includes(row.status) ||
              (where.error !== undefined && row.error !== where.error)) return { count: 0 };
          const { attempts, ...fields } = data;
          Object.assign(row, fields);
          row.attempts += attempts?.increment ?? 0;
          return { count: 1 };
        },
        findUniqueOrThrow: async ({ where }: { where: { id: string } }) => rows.get(where.id),
      },
    },
  };
});

vi.mock("../src/config/database", () => ({ prisma }));
vi.mock("../src/config/s3", () => ({ s3: {}, S3_BUCKET: "mock", originalObjectKey: (key: string) => key }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }));

const document = { id: "doc", sourceSha256: "pdf", totalPages: 49 };
const limits = { maxRecoveryPages: 1, maxVisualPages: pages.length };
const run = (signal = new AbortController().signal) => new PipelineArtifactsService().visualsAndRecovery("email", document, signal, limits);
const retry = (selected: number[], confirmedFromLogs = false) => new PipelineArtifactsService()
  .visualsAndRecovery("email", document, new AbortController().signal, {
    ...limits, maxRecoveryPages: 0, graniteRetry: { pages: new Set(selected), confirmedFromLogs },
  });
function failedPage(page: number, error: string) {
  const id = String(page);
  rows.set(id, { id, status: "FAILED", attempts: 3, error, modelPreset: "granite_vision_v3_3" });
}
const pdf = { attachmentId: "attachment", sha256: "pdf", bytes: Buffer.from("%PDF-test"), filename: "fixture.pdf" };
const completed = (page: number) => Response.json({ status: "success", document: { json_content: {
  pages: { [page]: {} }, texts: [], tables: [], pictures: [{}],
} } });

beforeEach(() => {
  rows.clear();
  vi.spyOn(PdfSourceService.prototype, "getPdf").mockResolvedValue(pdf as Awaited<ReturnType<PdfSourceService["getPdf"]>>);
  vi.spyOn(ExtractionRepository.prototype, "verifyBatch").mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("visual extraction checkpoints", () => {
  it("persists a Docling failure, continues to page 49, and skips both on a subsequent run", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: "failure", errors: [{ error_message: "Conversion deadline reached" }] }))
      .mockResolvedValueOnce(completed(49));
    vi.stubGlobal("fetch", fetch);
    await run();
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 1,
      error: "Docling extraction failed: failure (Conversion deadline reached)" });
    expect(rows.get("49")).toMatchObject({ status: "COMPLETE", attempts: 1 });
    expect(fetch.mock.calls.map(([, request]) => request.body.getAll("page_range"))).toEqual([["48", "48"], ["49", "49"]]);
    await run();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("persists at most two attempts for a rate-limited page across runs", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(completed(49));
    vi.stubGlobal("fetch", fetch);
    await run();
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 2, error: "Docling HTTP error: 429" });
    await run();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("persists parent cancellation and does not continue or retry the interrupted request", async () => {
    const shutdown = new AbortController();
    const fetch = vi.fn().mockImplementationOnce(async () => {
      shutdown.abort(new Error("worker stopped"));
      throw new Error("HTTP aborted");
    }).mockResolvedValueOnce(completed(49));
    vi.stubGlobal("fetch", fetch);
    await expect(run(shutdown.signal)).rejects.toThrow("worker stopped");
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 1, error: "Visual extraction cancelled" });
    expect(rows.has("49")).toBe(false);
    await run();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("records an interrupted claim without resubmitting it", async () => {
    rows.set("48", { id: "48", status: "PROCESSING", attempts: 1, error: null });
    const fetch = vi.fn().mockResolvedValueOnce(completed(49));
    vi.stubGlobal("fetch", fetch);
    await run();
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 1, error: "Interrupted visual extraction" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("aborts the HTTP request on its visual deadline and records the configured timeout", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const fetch = vi.fn().mockImplementationOnce(async (_url, { signal }) => {
      deadline.abort();
      signal.throwIfAborted();
    });
    vi.stubGlobal("fetch", fetch);
    await expect(new DoclingService().extractPdf(pdf.bytes, pdf.filename, 48, 48, { enableCharts: true }))
      .rejects.toThrow(/Docling request timed out after \d+ ms/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("gives only the selected failed Granite page one attempt and preserves successful visual results", async () => {
    failedPage(48, "Docling extraction failed: failure (Liger RMSNorm requires Triton)");
    const fetch = vi.fn().mockResolvedValueOnce(completed(49)).mockResolvedValueOnce(completed(48));
    vi.stubGlobal("fetch", fetch);
    await run();
    const successful = { ...rows.get("49") };
    await retry([48, 49]);
    expect(rows.get("48")).toMatchObject({ status: "COMPLETE", attempts: 4, error: null });
    expect(rows.get("49")).toEqual(successful);
    await retry([48]);
    expect(fetch.mock.calls.map(([, request]) => request.body.getAll("page_range"))).toEqual([["49", "49"], ["48", "48"]]);
  });

  it("requires log confirmation for a generic legacy error and never retries unrelated failures", async () => {
    failedPage(48, "Docling HTTP error: 500");
    failedPage(49, "Docling request timed out after 1860000 ms");
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    await retry([48, 49]);
    expect(fetch).not.toHaveBeenCalled();
    await retry([48, 49], true);
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 4, error: "Granite initialization retry: Docling HTTP error: 429" });
    expect(rows.get("49")).toMatchObject({ status: "FAILED", attempts: 3 });
    await retry([48, 49], true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not claim a fresh page or repeat a Granite retry interrupted after claiming", async () => {
    rows.set("48", { id: "48", status: "PROCESSING", attempts: 4, error: "Granite initialization retry: Liger requires Triton" });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await retry([48, 49]);
    expect(rows.get("48")).toMatchObject({ status: "FAILED", attempts: 4, error: "Granite initialization retry: Interrupted visual extraction" });
    expect(rows.has("49")).toBe(false);
    await retry([48, 49], true);
    expect(fetch).not.toHaveBeenCalled();
  });
});
