import { beforeEach, describe, expect, it, vi } from "vitest";

const recovery = vi.hoisted(() => ({ upsert: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() }));
vi.mock("../src/config/database", () => ({ prisma: { pageRecovery: recovery } }));

import { TargetedTableRecoveryRepository, recoveryHash } from "../src/repositories/targeted-table-recovery.repository";
import { prioritizeTableRecovery } from "../src/services/targeted-table-recovery.service";
import { compareTableRecovery, doclingPdfBox, matchTables, type RecoveryTable } from "../src/utils/table-recovery-comparison";

function table(id: string, texts: string[], left = 0): RecoveryTable {
  return {
    id, box: { left, right: left + 100, top: 0, bottom: 100 }, rows: texts.length, columns: 1,
    cells: texts.map((text, row) => ({
      text, row, rowEnd: row + 1, column: 0, columnEnd: 1, rowHeader: false, columnHeader: row === 0, box: null,
    })),
  };
}

describe("table recovery comparison", () => {
  it("prioritizes actionable overlap and combined values over low severity volume", () => {
    const basic = { severityScore: 2, recoveryFindings: 1, anomalousCells: 1, ambiguousGeometry: 0 };
    const ranked = prioritizeTableRecovery([
      { ...basic, pageNumber: 1, categories: {} },
      { ...basic, pageNumber: 2, categories: { COMBINED_VALUES: 2 } },
      { ...basic, pageNumber: 3, categories: { MERGED_CELL_BOUNDARY: 1 }, ambiguousGeometry: 1 },
      { ...basic, pageNumber: 4, categories: {}, recoveryFindings: 0, severityScore: 50 },
    ]);
    expect(ranked.map(page => page.pageNumber)).toEqual([3, 2, 1]);
  });

  it("maps all corners through bottom-left units, rotation and crop, and leaves invalid boxes unmapped", () => {
    const image = { width: 40, height: 60, crop: { left: 10, top: 20, width: 60, height: 40 },
      rotation: 90 as const, viewportTransform: [2, 0, 0, -2, 0, 200] };
    const raw = { l: 5, r: 15, t: 25, b: 15, coord_origin: "BOTTOMLEFT" };
    const size = { width: 20, height: 30 };
    expect(doclingPdfBox(raw, size, image)).toEqual({ left: 10, right: 20, top: 75, bottom: 85 });
    expect(doclingPdfBox({ ...raw, coord_origin: "UNKNOWN" }, size, image)).toBeNull();
    expect(doclingPdfBox(raw, size, { ...image, viewportTransform: [0, 0, 0, 0, 0, 0] })).toBeNull();
  });

  it("matches regions rather than result order and avoids ambiguous matches", () => {
    const original = [table("left", ["A"], 0), table("right", ["B"], 150)];
    const recovered = [table("new-right", ["B"], 150), table("new-left", ["A"], 2)];
    expect(matchTables(original, recovered).map(pair => pair.recovered.id)).toEqual(["new-left", "new-right"]);
    expect(matchTables(original, [...recovered, table("overlap", ["A"], 2)]).map(pair => pair.primary.id)).toEqual(["right"]);
    expect(compareTableRecovery(original, [recovered[0]!]).decision).toBe("AMBIGUOUS");
  });

  it("flags lost numeric values, protected negatives and a new anomaly", () => {
    const primary = table("old", ["FY 2023-24", "(171.9)", "12"]);
    const recovered = table("new", ["FY 2023-24", "171.9", "1,,2"]);
    const report = compareTableRecovery([primary], [recovered]);
    expect(report.decision).toBe("REGRESSION");
    expect(report.tables[0]?.lost.numericValues).toContain("12");
    expect(report.tables[0]?.lost.validFormats).toContain("(171.9)");
    expect(report.tables[0]?.newAnomalies.map(finding => finding.type)).toContain("SUSPICIOUS_SEPARATORS");
  });

  it("keeps a clean control with valid financial formats as no improvement", () => {
    const text = ["Salary", "195-200", "130-135 (160–165)", "(171.9)", "£'000²5", "7&9", "£39,040", "100%"];
    const report = compareTableRecovery([table("old", text)], [table("new", text)]);
    expect(report.decision).toBe("NO_IMPROVEMENT");
    expect(report.tables[0]?.before.anomalyCount).toBe(0);
    expect(report.tables[0]?.after.anomalyCount).toBe(0);
    expect(report.requiresOriginalImageReview).toBe(true);
  });

  it("requires image review when a possible dash substitution erases a glyph", () => {
    const report = compareTableRecovery([table("old", ["Amount (£)", "一"])], [table("new", ["Amount (£)", "–"])]);
    // The original glyph may be real text, so its disappearance prevents an improvement claim.
    expect(report.decision).toBe("REGRESSION");
    expect(report.requiresOriginalImageReview).toBe(true);
  });

  it("keeps a changed header association ambiguous even if overlap disappears", () => {
    const primary = table("old", ["Year 2024", "100"]);
    primary.cells[0]!.rowEnd = 2;
    const report = compareTableRecovery([primary], [table("new", ["Year 2024", "100"])]);
    // Removing the overlap also changes the numeric cell's associated header.
    expect(report.decision).toBe("AMBIGUOUS");
    expect(report.tables[0]?.fewerAnomalies).toBe(true);
    expect(report.tables[0]?.associationChanges).toBe(1);
  });

  it("proposes an improvement candidate when data-cell overlap disappears without losing evidence", () => {
    const primary = table("old", ["Year 2024", "100", "120"]);
    primary.cells[1]!.rowEnd = 3;
    const report = compareTableRecovery([primary], [table("new", ["Year 2024", "100", "120"])]);
    expect(report.decision).toBe("IMPROVEMENT_CANDIDATE");
    expect(report.requiresOriginalImageReview).toBe(true);
  });
});

describe("recovery persistence", () => {
  const repository = new TargetedTableRecoveryRepository();
  const imageBytes = Uint8Array.of(1, 2, 3);
  const input = { pageId: "page", imageBytes, rotation: 0, metadata: { strategy: "original" } };
  const row = { id: "attempt", imageBytes, imageSha256: recoveryHash(imageBytes), metadata: input.metadata };

  beforeEach(() => vi.resetAllMocks());

  it("reuses a verified complete attempt without extracting or rewriting", async () => {
    recovery.upsert.mockResolvedValue({ ...row, status: "COMPLETE", rawJson: "{}", rawSha256: recoveryHash("{}") });
    const extract = vi.fn();
    const result = await repository.run(input, extract);
    expect(result.reused).toBe(true);
    expect(extract).not.toHaveBeenCalled();
    expect(recovery.updateMany).not.toHaveBeenCalled();
    expect(recovery.upsert.mock.calls[0]?.[0].update).toEqual({});
  });

  it("records a failed conversion with evidence and permits retrying the same key", async () => {
    recovery.upsert.mockResolvedValue({ ...row, status: "PENDING" });
    recovery.updateMany.mockResolvedValue({ count: 1 });
    const extract = vi.fn().mockRejectedValue(new Error("converter unavailable"));
    await expect(repository.run(input, extract)).rejects.toThrow("Recovery attempt failed: converter unavailable");
    expect(recovery.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", error: "converter unavailable" }),
    }));
    const firstKey = recovery.upsert.mock.calls[0]?.[0].where;
    recovery.upsert.mockResolvedValue({ ...row, status: "FAILED" });
    recovery.update.mockResolvedValue({ ...row, rawJson: "{}", rawSha256: recoveryHash("{}") });
    await expect(repository.run(input, async () => ({ rawJson: "{}", geometry: [] }))).resolves.toMatchObject({ reused: false });
    expect(recovery.upsert.mock.calls[1]?.[0].where).toEqual(firstKey);
  });

  it("does not start a duplicate while another worker owns the attempt", async () => {
    recovery.upsert.mockResolvedValue({ ...row, status: "PROCESSING" });
    recovery.updateMany.mockResolvedValue({ count: 0 });
    const extract = vi.fn();
    await expect(repository.run(input, extract)).rejects.toThrow("already processing");
    expect(extract).not.toHaveBeenCalled();
  });

  it("reuses a matching image and converter config across strategy labels", async () => {
    recovery.findMany.mockResolvedValue([
      { ...row, id: "wrong-preset", metadata: { dpi: 300, converter: { ocrPreset: "different", tableMode: "accurate" } },
        rawJson: "{}", rawSha256: recoveryHash("{}") },
      { ...row, id: "wrong-dpi", metadata: { dpi: 400, converter: { tableMode: "accurate", ocrPreset: "rapid" } },
        rawJson: "{}", rawSha256: recoveryHash("{}") },
      { ...row, id: "same-input", metadata: { dpi: 300, converter: { tableMode: "accurate", ocrPreset: "rapid" } },
        rawJson: "{}", rawSha256: recoveryHash("{}") },
    ]);
    await expect(repository.findIdenticalResponse("page", imageBytes, 300, { ocrPreset: "rapid", tableMode: "accurate" }))
      .resolves.toMatchObject({ id: "same-input" });
  });
});
