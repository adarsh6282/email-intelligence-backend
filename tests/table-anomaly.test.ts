import { describe, expect, it } from "vitest";
import { detectTableAnomalies, type TableFindingType } from "../src/utils/table-anomaly";

describe("detectTableAnomalies", () => {
  it.each<[string, TableFindingType, boolean]>([
    ["133 345-350", "COMBINED_VALUES", true],
    ["185-190 5%", "MIXED_MONETARY_PERCENTAGE", true],
    ["84 255-260", "COMBINED_VALUES", true],
    ["一", "OCR_DASH_SUBSTITUTION", false],
    ["ー", "OCR_DASH_SUBSTITUTION", false],
    ["195-200", "NUMERIC_RANGE", false],
    ["130-135 (160–165)", "COMPOUND_FINANCIAL_RANGE", false],
    ["49,721 (67,505)", "COMPOUND_FINANCIAL_AMOUNT", false],
    ["£'000²5", "FOOTNOTED_CURRENCY_DECLARATION", false],
    ["7&9", "MULTIPLE_NOTE_REFERENCES", false],
    ["10–12%", "NUMERIC_RANGE", false],
    ["£1m to £2m", "NUMERIC_RANGE", false],
    ["£10 5%", "MIXED_MONETARY_PERCENTAGE", true],
    ["23 47", "COMBINED_VALUES", true],
    ["(171.9", "UNBALANCED_PARENTHESES", true],
    [")171.9(", "UNBALANCED_PARENTHESES", true],
    ["1 234", "SUSPICIOUS_SEPARATORS", false],
    ["1,23", "SUSPICIOUS_SEPARATORS", false],
    ["1,,234", "SUSPICIOUS_SEPARATORS", false],
    ["12/34", "AMBIGUOUS_NUMERIC_FORMAT", false],
  ])("classifies %s as %s", (raw, type, recommendRecovery) => {
    expect(detectTableAnomalies(raw)).toEqual([
      expect.objectContaining({ type, rawValue: raw, recommendRecovery }),
    ]);
  });

  it.each(["(171.9)", "£39,040", "100%", "-75.25", "£20m", "–", "—", "-", "nil", "", "2025-12-31", "Turnover (42%)", "2025"])(
    "leaves ordinary values and labels alone (%s)",
    raw => expect(detectTableAnomalies(raw)).toEqual([]),
  );

  it("preserves whitespace and uses financial context for OCR recovery", () => {
    expect(detectTableAnomalies("  一 ", { columnHeaders: ["Amount (£)"] })).toEqual([
      expect.objectContaining({ type: "OCR_DASH_SUBSTITUTION", rawValue: "  一 ", severity: "MEDIUM", recommendRecovery: true }),
    ]);
  });

  it("uses note context for comma-separated references", () => {
    expect(detectTableAnomalies("7, 9", { columnHeaders: ["Note"] })).toEqual([
      expect.objectContaining({ type: "MULTIPLE_NOTE_REFERENCES", severity: "INFO" }),
    ]);
  });

  it("flags a data-cell boundary only with confirmed grid overlap", () => {
    expect(detectTableAnomalies("42", { overlappingCellIds: [] })).toEqual([]);
    expect(detectTableAnomalies("42", { overlappingCellIds: ["peer"], isHeader: true })).toEqual([]);
    expect(detectTableAnomalies("42", { overlappingCellIds: ["peer"] })).toEqual([
      expect.objectContaining({ type: "MERGED_CELL_BOUNDARY", severity: "HIGH", recommendRecovery: true }),
    ]);
  });
});
