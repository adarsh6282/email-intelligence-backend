import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  readFile: vi.fn(), transaction: vi.fn(), createReport: vi.fn(), readReport: vi.fn(),
}));
vi.mock("node:fs/promises", async original => ({ ...await original<typeof import("node:fs/promises")>(), readFile: mock.readFile }));
vi.mock("../src/config/database", () => ({ prisma: {
  $transaction: mock.transaction,
  validationRun: { create: mock.createReport, findUniqueOrThrow: mock.readReport },
} }));

import { FinancialV6Service } from "../src/services/financial-v6.service";
import { ValidationRepository } from "../src/repositories/validation.repository";
import type { ValidationReport } from "../src/types/validation.types";
import { financialChunkCell, financialRetrievalPolicy } from "../src/utils/financial-retrieval";
import { canonical, revisionHash, sha256, V5, V6, V6_ALGORITHM, type EvidenceUnit,
  type FinancialV6Record } from "../src/utils/financial-v6-evidence";

const emailId = "6e4acd75-a7c4-46c3-9735-53a64a3ef14b";
const docId = "document-a";
const sourceSha = "source-file-hash";
const rawJson = JSON.stringify({ status: "success", document: { json_content: { pages: { 1: {} } } } });
const extractionHash = sha256(rawJson);
const source: EvidenceUnit = {
  id: "amount", sourceKey: "cell", batchId: "batch", parentSourceKey: "table", type: "TABLE_CELL", label: "cell",
  rawText: "£10", pageNumbers: [1], rowStart: 1, rowEnd: 2, columnStart: 0, columnEnd: 1,
  isColumnHeader: false, isRowHeader: false, needsReview: false, reviewReasons: [],
  batch: { documentId: docId, rawSha256: extractionHash },
};
const table: EvidenceUnit = { ...source, id: "table-unit", sourceKey: "table", parentSourceKey: null, type: "TABLE" };
const row: FinancialV6Record = {
  sourceUnitId: source.id, revision: V6, extractionHash, rawValue: "£10", numericValue: "10", scaledValue: "10",
  currency: "GBP", scale: "1", isPercentage: false, rowHeaders: ["Revenue"], columnHeaders: ["2025"],
  headerUnitIds: [], contextUnitIds: [], pageNumbers: [1], status: "CANDIDATE", reviewReasons: [],
  measurementType: "MONETARY", tableKind: "FINANCIAL",
};
const parent = { ...row, revision: V5, id: "parent", createdAt: new Date(0) };
const counts = { total: 1, candidates: 1, needsReview: 0, missing: 0, nonNumeric: 0 };
const corrections = { rowHeadersRecovered: 0, noteReferencesResolved: 0, currencyResolved: 0, quartileCorrections: 0 };
const manifest = {
  emailId, parentRevision: V5, revision: V6, algorithm: V6_ALGORITHM,
  configuration: {
    arithmeticPrecision: 100,
    diagnosticInputRevision: V5,
    recoveryPolicy: "primary-only; exact cell findings and overlap peers; no recovery promotion",
    continuationPolicy: "confirmed adjacent pages and matching extraction hashes",
  },
  primary: [{ documentId: docId, sourceSha256: sourceSha, physicalPages: 1, batches: [{
    id: "batch", extractionHash, startPage: 1, endPage: 1, normalizationVersion: "normalization-v1",
  }] }],
  sourceEvidenceHash: sha256(canonical([source, table])), continuationEvidenceHash: sha256(canonical([])),
  parentHash: revisionHash([parent]), recoveryEvidence: [], outputHash: revisionHash([row]), records: 1,
  summary: { v5: counts, v6: counts, newlyResolved: 0, downgraded: 0, newlyFlaggedAnomalies: 0,
    anomalyReview: 0, invalidEvidenceReferences: 0, duplicates: 0, reviewReasons: [], corrections },
};

function useSnapshot(records: FinancialV6Record[] = [row], units = [source, table]) {
  mock.readFile.mockResolvedValue(JSON.stringify(manifest));
  const db = {
    document: { findMany: vi.fn().mockResolvedValue([{
      id: docId, sourceSha256: sourceSha, totalPages: 1,
      pages: [{ pageNumber: 1, extractionStatus: "EXTRACTED", extractionBatchId: "batch" }],
      extractionBatches: [{ id: "batch", startPage: 1, endPage: 1, rawJson, rawSha256: extractionHash,
        status: "COMPLETE", normalizedAt: new Date(0), normalizationVersion: "normalization-v1" }],
    }]) },
    sourceUnit: { findMany: vi.fn().mockResolvedValue(units) },
    tableContinuation: { findMany: vi.fn().mockResolvedValue([]) },
    pageRecovery: { findMany: vi.fn().mockResolvedValue([]) },
    financialCell: { findMany: vi.fn(({ where }) => where.revision === V6
      ? records.map(record => ({ ...record, id: "stored", createdAt: new Date(0) })) : [parent]) },
  };
  mock.transaction.mockImplementation(callback => callback(db));
  return db;
}

beforeEach(() => vi.resetAllMocks());

describe("Financial V6 document activation", () => {
  it("returns committed records only for the document covered by a verified manifest", async () => {
    useSnapshot();
    const service = new FinancialV6Service();
    expect(await service.selectForDocument(emailId, docId, sourceSha)).toEqual({
      revision: V6, records: [row], manifestHash: sha256(canonical(manifest)), documentFinancialHash: revisionHash([row]),
    });
    expect(await service.selectForDocument(emailId, "other-document", sourceSha)).toMatchObject({
      revision: null, reason: expect.stringContaining("does not cover"),
    });
    expect(await service.selectForDocument(emailId, docId, "other-source")).toMatchObject({ revision: null });
  });

  it("declines a missing manifest without querying for a fallback", async () => {
    mock.readFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await new FinancialV6Service().selectForDocument(emailId, docId, sourceSha)).toMatchObject({
      revision: null, reason: expect.stringContaining("manifest is missing"),
    });
    expect(mock.transaction).not.toHaveBeenCalled();
  });

  it("declines incomplete V6 coverage even when V5 is complete", async () => {
    const db = useSnapshot([]);
    expect(await new FinancialV6Service().selectForDocument(emailId, docId, sourceSha)).toMatchObject({
      revision: null, reason: expect.stringContaining("Incomplete financial-v6 coverage"),
    });
    expect(db.financialCell.findMany.mock.calls.map(([input]) => input.where.revision)).toEqual([V5, V6]);
  });

  it("declines rows that pass structural checks but differ from the manifest output", async () => {
    useSnapshot([{ ...row, columnHeaders: ["2026"] }]);
    expect(await new FinancialV6Service().selectForDocument(emailId, docId, sourceSha)).toMatchObject({
      revision: null, reason: expect.stringContaining("do not match the manifest"),
    });
  });
});

describe("financial calculation restrictions and chunk context", () => {
  const sources = new Map([[source.id, source], [table.id, table]]);

  it("preserves references and emits clean monetary normalization only as a candidate", () => {
    const header = { ...source, id: "header" };
    const context = { ...source, id: "context" };
    const input = { ...row, headerUnitIds: [header.id], contextUnitIds: [context.id] };
    const policy = financialRetrievalPolicy(new Map([...sources, [header.id, header], [context.id, context]]),
      new Set([1]), [])(input);
    const chunk = financialChunkCell(input, policy);
    expect(policy.sourceIds).toEqual([source.id, header.id, context.id]);
    expect(chunk.evidence).toMatchObject({ measurementType: "MONETARY", headerUnitIds: [header.id],
      contextUnitIds: [context.id], verifiedCalculationInput: false });
    expect(chunk.text).toContain("Candidate normalized value: 10");
  });

  it("withholds normalization where the source page, continuation, or record requires review", () => {
    const contexts = [
      financialRetrievalPolicy(sources, new Set(), [])(row),
      financialRetrievalPolicy(sources, new Set([1]), [{
        previousTableId: table.id, nextTableId: "next-table", status: "PENDING_REVIEW",
      }])(row),
      financialRetrievalPolicy(sources, new Set([1]), [])({ ...row, status: "NEEDS_REVIEW", reviewReasons: ["OCR anomaly"] }),
    ];
    for (const context of contexts) {
      expect(context.normalizedMonetaryCandidate).toBeNull();
      expect(context.verifiedCalculationInput).toBe(false);
      expect(context.needsReview).toBe(true);
      const chunk = financialChunkCell(row, context);
      expect(chunk.text).toContain("Review reasons:");
      expect(chunk.text).not.toContain("Candidate normalized value");
    }
  });

  it.each(["RANGE", "COMPOUND_RANGE", "RATIO", "NOTE_REFERENCE"])("preserves %s without requiring a monetary scalar", measurementType => {
    const record = { ...row, measurementType, rawValue: "195–200", scaledValue: null, numericValue: null };
    const policy = financialRetrievalPolicy(sources, new Set([1]), [])(record);
    expect(policy.normalizedMonetaryCandidate).toBeNull();
    const chunk = financialChunkCell(record, policy);
    expect(chunk.text).toContain("195–200");
    expect(chunk.evidence.measurementType).toBe(measurementType);
    expect(policy.needsReview).toBe(false);
  });
});

describe("validation report read-back", () => {
  const report: ValidationReport = {
    documentId: docId, sourceSha256: sourceSha, revision: "validation-v6", status: "REVIEW_REQUIRED",
    financialRevision: V6, financialManifestHash: "manifest", financialRevisionHash: revisionHash([row]),
    financialCoverage: { expected: 1, covered: 1, ...counts }, retrievalEligible: true,
    financialCalculation: { normalizedMonetaryCandidates: 1, restrictedRecords: 0, verifiedCalculationInputs: 0 },
    totalPages: 1, checkedPages: 1, totalBatches: 1, normalizedBatches: 1, financialCells: 1, threadSegments: 1,
    blockingCount: 0, reviewCount: 1, issues: [{ severity: "REVIEW", code: "VISUAL_EXTRACTION_MISSING", message: "Review chart" }],
  };

  it("returns the committed report ID and independently calculated hash", async () => {
    mock.createReport.mockImplementation(async ({ data }) => {
      mock.readReport.mockResolvedValue({ ...data, id: "run" });
      return { id: "run" };
    });
    await expect(new ValidationRepository().saveReport(report)).resolves.toEqual({ id: "run", sha256: sha256(JSON.stringify(report)) });
  });

  it("rejects a corrupt committed report", async () => {
    mock.createReport.mockImplementation(async ({ data }) => {
      mock.readReport.mockResolvedValue({ ...data, reportJson: "{}", id: "run" });
      return { id: "run" };
    });
    await expect(new ValidationRepository().saveReport(report)).rejects.toThrow("integrity failed");
  });
});
