import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("../src/config/database", () => ({ prisma: { $transaction: mock.transaction } }));

import { FinancialV6Repository, saveImmutableFinancialV6, verifyImmutableRevision } from "../src/repositories/financial-v6.repository";
import { FinancialV6CorrectionService } from "../src/services/financial-v6-correction.service";
import { indexFinancialEvidence, validateFinancialRevision, V5, V6, type EvidenceUnit,
  type FinancialV6Record } from "../src/utils/financial-v6-evidence";
import { detectTableAnomalies } from "../src/utils/table-anomaly";
import type { Prisma } from "../src/generated/prisma/client";

function unit(id: string, props: Partial<EvidenceUnit> = {}): EvidenceUnit {
  return { id, sourceKey: id, batchId: "b1", parentSourceKey: "table", type: "TABLE_CELL", label: "table_cell",
    rawText: "10", pageNumbers: [1], rowStart: 1, rowEnd: 2, columnStart: 2, columnEnd: 3,
    isRowHeader: false, isColumnHeader: false, needsReview: false, reviewReasons: [],
    batch: { documentId: "doc", rawSha256: "hash-1" }, ...props };
}

function value(source: EvidenceUnit, props: Partial<FinancialV6Record> = {}): FinancialV6Record {
  return { sourceUnitId: source.id, revision: V5, extractionHash: source.batch.rawSha256!, rawValue: source.rawText ?? "",
    numericValue: "10", scaledValue: null, currency: null, scale: null, isPercentage: false, rowHeaders: [], columnHeaders: [],
    headerUnitIds: [], contextUnitIds: [], pageNumbers: source.pageNumbers, status: "CANDIDATE", reviewReasons: [],
    measurementType: "UNKNOWN", tableKind: "UNKNOWN", ...props };
}

const correction = new FinancialV6CorrectionService();
const table = unit("table-1", { sourceKey: "table", type: "TABLE", parentSourceKey: null });

describe("derived V6 financial corrections", () => {
  it("recovers multiple descriptive row labels with their exact source IDs", () => {
    const source = unit("amount");
    const left = unit("left-header", { rawText: "Description", rowStart: 0, rowEnd: 1,
      columnStart: 0, columnEnd: 1, isColumnHeader: true });
    const right = unit("right-header", { rawText: "Category", rowStart: 0, rowEnd: 1,
      columnStart: 1, columnEnd: 2, isColumnHeader: true });
    const a = unit("left-label", { rawText: "Staff", columnStart: 0, columnEnd: 1 });
    const b = unit("right-label", { rawText: "Pension", columnStart: 1, columnEnd: 2 });
    const result = correction.derive(value(source, { status: "NEEDS_REVIEW", reviewReasons: ["Row heading unresolved"] }),
      source, [source, left, right, a, b], [], [], false);
    expect(result.record).toMatchObject({ rowHeaders: ["Staff", "Pension"], status: "CANDIDATE",
      contextUnitIds: [a.id, b.id, left.id, right.id] });
    expect(result.changes.rowHeadersRecovered).toBe(1);
  });

  it("inherits a footnoted unit and scales the original negative with exact decimal arithmetic", () => {
    const source = unit("salary", { rawText: "(171.9)" });
    const declaration = unit("unit", { rawText: "£'000²5", rowStart: 0, rowEnd: 1, columnStart: 0,
      columnEnd: 1, isColumnHeader: true });
    const footnote = unit("foot", { rawText: "25 Figures are in thousands.", type: "TEXT", label: "footnote", parentSourceKey: null });
    const base = value(source, { numericValue: "-171.9", columnHeaders: ["Salary"], status: "NEEDS_REVIEW",
      reviewReasons: ["Currency or measurement unit unresolved"] });
    const result = correction.derive(base, source, [declaration, source], [footnote], [], false).record;
    expect(result).toMatchObject({ numericValue: "-171.9", scaledValue: "-171900", status: "CANDIDATE",
      currency: "GBP", scale: "1000", contextUnitIds: [declaration.id, footnote.id] });
    expect(correction.derive(base, source, [declaration, source], [], [], false).record.scaledValue).toBeNull();
  });

  it("corrects quartile monetary, ratio and percentage classifications and preserves year uncertainty", () => {
    const run = (rawText: string, numericValue: string, props: Partial<FinancialV6Record> = {}) => {
      const source = unit("quartile", { rawText });
      return correction.derive(value(source, { numericValue, columnHeaders: ["Upper quartile (75%)"], ...props }),
        source, [], [], [], false).record;
    };
    expect(run("£39,040", "39040", { isPercentage: true })).toMatchObject({ measurementType: "MONETARY", isPercentage: false,
      scaledValue: null, status: "NEEDS_REVIEW", reviewReasons: ["Quartile year mapping requires verification"] });
    expect(run("1.2", "1.2", { rowHeaders: ["Ratio"] })).toMatchObject({ measurementType: "RATIO", scaledValue: null });
    expect(run("100%", "100")).toMatchObject({ measurementType: "PERCENTAGE", isPercentage: true, scaledValue: null });
  });

  it("classifies references and preserves non-scalar ranges without manufacturing values", () => {
    const note = unit("note", { rawText: "7" });
    const normalized = correction.derive(value(note, { numericValue: "7", columnHeaders: ["Note"] }), note, [], [], [], false).record;
    expect(normalized).toMatchObject({ measurementType: "NOTE_REFERENCE", numericValue: null, scaledValue: null });
    for (const [rawText, measurementType] of [["195-200", "RANGE"], ["130-135 (160–165)", "COMPOUND_RANGE"],
      ["7&9", "NOTE_REFERENCE"]]) {
      const source = unit("compound", { rawText });
      expect(correction.derive(value(source), source, [], [], detectTableAnomalies(rawText!), false).record)
        .toMatchObject({ rawValue: rawText, numericValue: null, scaledValue: null, measurementType, status: "NON_NUMERIC" });
    }
  });

  it("flags suspicious non-numeric content and exact overlap peers without promoting recovery data", () => {
    const source = unit("combined", { rawText: "133 345-350" });
    const record = correction.derive(value(source, { numericValue: null, status: "NON_NUMERIC" }), source, [], [],
      detectTableAnomalies(source.rawText!), false).record;
    expect(record).toMatchObject({ rawValue: "133 345-350", numericValue: null, scaledValue: null, status: "NEEDS_REVIEW" });
    expect(record.reviewReasons[0]).toContain("COMBINED_VALUES");
    const peer = unit("affected");
    const parent = value(peer, { measurementType: "MONETARY", currency: "GBP", scale: "1", scaledValue: "10" });
    expect(correction.derive(parent, peer, [], [], [], true).record).toMatchObject({
      status: "NEEDS_REVIEW", scaledValue: null, numericValue: "10",
    });
    expect(correction.derive(parent, peer, [], [], [], false).record.scaledValue).toBe("10");
  });
});

describe("V6 evidence validation", () => {
  it("rejects missing input, duplicate data and invalid references", () => {
    const source = unit("data");
    const evidence = indexFinancialEvidence([source, table], []);
    expect(() => validateFinancialRevision([], evidence, V5)).toThrow("Incomplete financial-v5 coverage");
    expect(() => validateFinancialRevision([value(source), value(source)], evidence, V5)).toThrow("Duplicate");
    expect(() => validateFinancialRevision([value(source, { contextUnitIds: ["unavailable"] })], evidence, V5)).toThrow("Invalid context");
  });

  it("requires confirmed adjacent continuation with source hashes for inherited headers", () => {
    const source = unit("data");
    const previous = unit("prior-table", { sourceKey: "table", parentSourceKey: null, type: "TABLE", batchId: "b0",
      pageNumbers: [0], batch: { documentId: "doc", rawSha256: "hash-0" } });
    const header = unit("prior-header", { columnStart: 0, columnEnd: 3, batchId: "b0", isColumnHeader: true,
      pageNumbers: [0], batch: previous.batch });
    const link = { previousTableId: previous.id, nextTableId: table.id, previousPage: 0, nextPage: 1,
      documentId: "doc", previousBatchHash: "hash-0", nextBatchHash: "hash-1" } as const;
    const record = value(source, { headerUnitIds: [header.id] });
    const verify = (overrides: { status: "PENDING_REVIEW" | "CONFIRMED"; previousBatchHash?: string }) =>
      validateFinancialRevision([record], indexFinancialEvidence([source, table, previous, header], [{ ...link, ...overrides }]), V5);
    expect(() => verify({ status: "PENDING_REVIEW" })).toThrow("Unconfirmed");
    expect(() => verify({ status: "CONFIRMED", previousBatchHash: "mismatch" })).toThrow("Unconfirmed");
    expect(() => verify({ status: "CONFIRMED" })).not.toThrow();
  });

  it("rejects uncertain or mathematically incorrect scaled values", () => {
    const source = unit("data");
    const evidence = indexFinancialEvidence([source, table], []);
    const record = value(source, { revision: V6, measurementType: "MONETARY", currency: "GBP", scale: "1000", scaledValue: "999" });
    expect(() => validateFinancialRevision([record], evidence, V6)).toThrow("scaling");
    expect(() => validateFinancialRevision([{ ...record, scaledValue: "10000", status: "NEEDS_REVIEW" }], evidence, V6)).toThrow("scaling");
    expect(() => validateFinancialRevision([{ ...record, scaledValue: "10000" }], evidence, V6)).not.toThrow();
  });
});

describe("immutable V6 persistence", () => {
  const record = value(unit("data"), { revision: V6 });
  const rows = [{ ...record, id: "db-assigned", createdAt: new Date(0) }];
  const db = { financialCell: { createMany: vi.fn(), findMany: vi.fn() } };
  const tx = db as unknown as Prisma.TransactionClient;

  beforeEach(() => vi.resetAllMocks());

  it("inserts and verifies staged records, then idempotently reuses them on replay", async () => {
    db.financialCell.findMany.mockResolvedValueOnce([]).mockResolvedValue(rows);
    db.financialCell.createMany.mockResolvedValue({ count: 1 });
    await expect(saveImmutableFinancialV6(tx, "email", [record])).resolves.toEqual({ created: 1, reused: 0 });
    await expect(saveImmutableFinancialV6(tx, "email", [record])).resolves.toEqual({ created: 0, reused: 1 });
    expect(db.financialCell.createMany).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicates and revision conflicts before any insert", async () => {
    db.financialCell.findMany.mockResolvedValue([{ ...rows[0], reviewReasons: ["different"] }]);
    await expect(saveImmutableFinancialV6(tx, "email", [record, record])).rejects.toThrow("unique");
    await expect(saveImmutableFinancialV6(tx, "email", [record])).rejects.toThrow("revision conflict");
    expect(db.financialCell.createMany).not.toHaveBeenCalled();
  });

  it("throws within the transaction when staged or committed values differ", async () => {
    mock.transaction.mockImplementation(async callback => callback(tx));
    db.financialCell.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...rows[0], scaledValue: "corrupt" }]);
    db.financialCell.createMany.mockResolvedValue({ count: 1 });
    await expect(new FinancialV6Repository().persist("email", async () => ({ records: [record] }))).rejects.toThrow("revision conflict");
    expect(mock.transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
    expect(() => verifyImmutableRevision([record], [{ ...record, rawValue: "corrupt" }])).toThrow("revision conflict");
  });
});
