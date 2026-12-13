import { describe, expect, it } from "vitest";
import { reconcileTable } from "../src/utils/table-reconciliation";
import { compareTableRecovery, doclingPdfBox, type RecoveryTable } from "../src/utils/table-recovery-comparison";
import { selectAlternativeStrategies } from "../src/services/table-reconciliation.service";

function table(id: string, rows: string[][]): RecoveryTable {
  return { id, rows: rows.length, columns: rows[0]!.length,
    box: { left: 0, right: 100, top: 0, bottom: 100 },
    cells: rows.flatMap((values, row) => values.map((text, column) => ({
      text, row, rowEnd: row + 1, column, columnEnd: column + 1, columnHeader: row === 0, rowHeader: false,
      box: { left: column * 30, right: column * 30 + 28, top: row * 15, bottom: row * 15 + 12 },
    }))) };
}

const attempt = (primary: RecoveryTable, alternatives: RecoveryTable[], attemptId = "attempt-1") =>
  ({ scopedPrimary: [primary], tables: alternatives, attemptId, strategy: "original", issue: null });

describe("recovery reconciliation", () => {
  it("chooses a safe structural alternative over one with numeric loss", () => {
    const primary = table("primary", [["Revenue"], ["42"], ["100"]]);
    primary.cells[1]!.rowEnd = 3;
    const better = table("fixed", [["Revenue"], ["42"], ["100"]]);
    const worse = table("worse", [["Revenue"], [""], ["100"]]);
    const report = reconcileTable(primary, [
      attempt(primary, [worse], "loses-number"), attempt(primary, [better], "keeps-numbers"),
    ], true);
    expect(report.decision).toBe("RECOVERY_CANDIDATE");
    expect(report.bestCandidateId).toBe("keeps-numbers");
    expect(report.primaryRetained).toBe(true);
    expect(report.calculationEligible).toBe(false);
    expect(report.relativeComparisons).toHaveLength(1);
  });

  it("requires manual review when years move between numeric values", () => {
    const primary = table("primary", [["2023–24", "2024–25"], ["42", "100"]]);
    const swapped = table("swapped", [["2024–25", "2023–24"], ["42", "100"]]);
    const report = reconcileTable(primary, [attempt(primary, [swapped])], true);
    expect(report.decision).toBe("MANUAL_REVIEW_REQUIRED");
    expect(report.evidence[0]?.changedYearAssociations).toHaveLength(2);
    expect(report.bestCandidateId).toBeNull();
  });

  it("rejects cleared overlap when a previously populated number disappears", () => {
    const primary = table("primary", [["Revenue"], ["42"], ["100"]]);
    primary.cells[1]!.rowEnd = 3;
    const fewer = table("fewer", [["Revenue"], ["42"], [""]]);
    const report = reconcileTable(primary, [attempt(primary, [fewer])], true);
    expect(report.decision).toBe("KEEP_PRIMARY");
    expect(report.evidence[0]?.comparison?.tables[0]?.after.overlaps).toBe(0);
    expect(report.evidence[0]?.comparison?.tables[0]?.lost.numericValues).toEqual(["100"]);
    expect(report.evidence[0]?.partial).toEqual([]);
  });

  it("proposes only a matching header role as partial when other content regresses", () => {
    const primary = table("primary", [["Revenue", "Amount"], ["Quarter", "42"]]);
    primary.cells[0]!.columnHeader = false;
    const alternative = table("partial", [["Revenue", "Amount"], ["Quarter", ""]]);
    const result = reconcileTable(primary, [attempt(primary, [alternative])], true);
    expect(result.decision).toBe("PARTIAL_RECOVERY_CANDIDATE");
    expect(result.evidence[0]?.partial[0]?.kind).toBe("HEADER_ROLE");
    expect(result.evidence[0]?.comparison?.decision).toBe("REGRESSION");
    expect(result.visuallyVerified).toBe(false);
    expect(result.calculationEligible).toBe(false);
    expect(reconcileTable(primary, [attempt(primary, [alternative])], false).bestCandidateId).toBeNull();
  });

  it("leaves ambiguous table regions and failed coordinate mapping unresolved", () => {
    const primary = table("primary", [["Amount"], ["42"]]);
    const one = table("one", [["Amount"], ["42"]]);
    const two = table("two", [["Amount"], ["42"]]);
    expect(reconcileTable(primary, [attempt(primary, [one, two])], true).decision).toBe("UNRESOLVED");
    one.box = doclingPdfBox(null, null, { width: 100, height: 100, rotation: 0,
      crop: { left: 0, top: 0, width: 100, height: 100 }, viewportTransform: [1, 0, 0, 1, 0, 0] });
    expect(one.box).toBeNull();
    expect(reconcileTable(primary, [attempt(primary, [one])], true).decision).toBe("UNRESOLVED");
  });

  it("leaves valid, identical evidence in primary and replays deterministically", () => {
    const primary = table("primary", [["Salary"], ["130-135 (160–165)"], ["(171.9)"], ["£'000²5"]]);
    const alternative = table("same", [["Salary"], ["130-135 (160–165)"], ["(171.9)"], ["£'000²5"]]);
    const attempts = [attempt(primary, [alternative])];
    const first = reconcileTable(primary, attempts, true);
    expect(first.decision).toBe("KEEP_PRIMARY");
    expect(first.bestCandidateId).toBeNull();
    expect(reconcileTable(primary, attempts, true)).toEqual(first);
  });
});

describe("bounded alternative plans", () => {
  it("uses contrast after a missed table, and high resolution only within the pixel cap", () => {
    const original = table("primary", [["Amount"], ["1"], ["2"], ["3"]]);
    expect(selectAlternativeStrategies(compareTableRecovery([original], []), true)).toEqual(["original", "contrast"]);
    const missing = table("alternative", [["Amount"], ["4"], ["5"], ["6"]]);
    const regression = compareTableRecovery([original], [missing]);
    expect(selectAlternativeStrategies(regression, true)).toEqual(["original", "high-resolution"]);
    expect(selectAlternativeStrategies(regression, false)).toEqual(["original", "contrast"]);
  });
});
