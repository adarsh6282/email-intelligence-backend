import { extractTableUnit, isNoteReference } from "./financial-context-v6";
import { parseFinancialValue } from "./financial-parser";

export type TableFindingType =
  | "COMBINED_VALUES"
  | "MIXED_MONETARY_PERCENTAGE"
  | "OCR_DASH_SUBSTITUTION"
  | "SUSPICIOUS_SEPARATORS"
  | "UNBALANCED_PARENTHESES"
  | "AMBIGUOUS_NUMERIC_FORMAT"
  | "MERGED_CELL_BOUNDARY"
  | "NUMERIC_RANGE"
  | "COMPOUND_FINANCIAL_RANGE"
  | "COMPOUND_FINANCIAL_AMOUNT"
  | "MULTIPLE_NOTE_REFERENCES"
  | "FOOTNOTED_CURRENCY_DECLARATION";

export type TableFindingSeverity = "INFO" | "LOW" | "MEDIUM" | "HIGH";

export interface TableFinding {
  type: TableFindingType;
  severity: TableFindingSeverity;
  rawValue: string;
  reason: string;
  recommendRecovery: boolean;
}

export interface TableAnomalyContext {
  rowHeaders?: string[];
  columnHeaders?: string[];
  measurementType?: string | null;
  isHeader?: boolean;
  overlappingCellIds?: string[];
}

const number = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const currency = String.raw`(?:GBP|USD|EUR|[£€$])`;
const amount = String.raw`(?:${currency}\s*)?${number}(?:\s*(?:%|bn|m|k))?`;
const range = String.raw`${amount}\s*(?:[-–—−]|\bto\b)\s*${amount}`;
const rangeOnly = new RegExp(`^${range}$`, "i");
const compoundRange = new RegExp(String.raw`^${range}\s*\(\s*${range}\s*\)$`, "i");
const compoundAmount = new RegExp(String.raw`^[+-]?${amount}\s+\(\s*[+-]?${amount}\s*\)$`, "i");
const numberOnly = new RegExp(`^${number}$`);
const combinedValues = new RegExp(
  String.raw`^(?:${range}|${amount})(?:\s+|\s*[;|]\s*)(?:${range}|${amount})(?:(?:\s+|\s*[;|]\s*)(?:${range}|${amount}))*$`,
  "i",
);
const currencyToken = /\b(?:GBP|USD|EUR)\b|[£€$]/gi;

export function detectTableAnomalies(rawValue: string, context: TableAnomalyContext = {}): TableFinding[] {
  const findings: TableFinding[] = [];
  const add = (type: TableFindingType, severity: TableFindingSeverity, reason: string, recommendRecovery = false) => {
    findings.push({ type, severity, rawValue, reason, recommendRecovery });
  };
  const value = rawValue.trim().replace(/[\u00a0\u202f]/g, " ");
  const headers = [...(context.rowHeaders ?? []), ...(context.columnHeaders ?? [])];
  const noteContext = context.measurementType === "NOTE_REFERENCE" || headers.some(isNoteReference);
  const numericContext = /^(?:MONETARY|PERCENTAGE|NUMBER|NUMERIC|COUNT|RATIO)$/.test(context.measurementType ?? "") ||
    /[£€$%]|\b(?:GBP|USD|EUR|amounts?|salary|revenue|percentage)\b/i.test(headers.join(" "));

  if (!context.isHeader && context.overlappingCellIds?.length) {
    add("MERGED_CELL_BOUNDARY", "HIGH",
      "A spanning data cell occupies grid positions already occupied by another extracted cell.", true);
  }

  if (/^[一ー]$/u.test(value)) {
    add("OCR_DASH_SUBSTITUTION", numericContext && !noteContext ? "MEDIUM" : "LOW",
      "A dash-like character could be an OCR substitution or genuine text.", numericContext && !noteContext && !context.isHeader);
    return findings;
  }

  const declaration = extractTableUnit(value);
  if (declaration) {
    if (declaration.footnote) {
      add("FOOTNOTED_CURRENCY_DECLARATION", "INFO", "Currency scale declaration with an attached footnote.");
    }
    return findings;
  }

  if (/^\d{1,4}(?:\s*&\s*\d{1,4})+$/.test(value) ||
      (noteContext && /^\d+(?:\s*(?:[,;]|\band\b)\s*\d+)+$/i.test(value))) {
    add("MULTIPLE_NOTE_REFERENCES", "INFO", "The cell has the form of multiple note references.");
    return findings;
  }
  if (!/\d/.test(value) || /^[+-]?\d{4}-\d{2}-\d{2}$/.test(value)) return findings;

  // Restrict malformed-number checks to cells made of numeric tokens, units and punctuation.
  const numericText = value.replace(currencyToken, "")
    .replace(/\b(?:to|bn|m|k)\b|(?<=\d)(?:bn|m|k)\b/gi, "");
  const numericShape = /^[\d\s.,()+%/;|:’'\-–—−]+$/.test(numericText);
  if (!numericShape) return findings;

  let balance = 0;
  for (const char of numericText) {
    if (char === "(") balance++;
    if (char === ")") balance--;
    if (balance < 0) break;
  }
  if (balance !== 0) {
    add("UNBALANCED_PARENTHESES", "MEDIUM", "A numeric-looking cell has unmatched or misordered parentheses.", !context.isHeader && !noteContext);
    return findings;
  }

  if (!currencyTokenPresent(value) && rangeOnly.test(value)) {
    add("NUMERIC_RANGE", "INFO", "A numeric interval with two endpoints.");
    return findings;
  }
  const withoutPercentages = numericText.replace(/\d[\d,.]*\s*%/g, "");
  if (value.includes("%") && /\d/.test(withoutPercentages) &&
      (currencyTokenPresent(value) || numericContext || combinedValues.test(value) || /\d\s*[-–—−]\s*\d/.test(value))) {
    add("MIXED_MONETARY_PERCENTAGE", "MEDIUM",
      "The cell contains both a percentage and a separate amount or range.", !context.isHeader && !noteContext);
    return findings;
  }

  if (compoundRange.test(value)) {
    add("COMPOUND_FINANCIAL_RANGE", "INFO", "Two ranges are expressed as a primary range and a parenthetical companion range.");
    return findings;
  }
  if (compoundAmount.test(value)) {
    add("COMPOUND_FINANCIAL_AMOUNT", "INFO", "An amount is followed by a parenthetical companion amount.");
    return findings;
  }
  if (rangeOnly.test(value)) {
    add("NUMERIC_RANGE", "INFO", "A numeric interval with two endpoints.");
    return findings;
  }

  // The financial parser intentionally rejects very long numeric strings.
  if ((value.match(/\d/g)?.length ?? 0) <= 58) {
    const parsed = parseFinancialValue(value);
    if (parsed.kind !== "NON_NUMERIC") {
      if (parsed.isPercentage && currencyTokenPresent(value)) {
        add("MIXED_MONETARY_PERCENTAGE", "MEDIUM",
          "The same numeric token carries both currency and percentage units.", !context.isHeader && !noteContext);
      }
      return findings;
    }
  }

  // Space grouping and decimal-comma conventions can be valid in another locale.
  const punctuated = numericText.match(/\d[\d.,'’]*[.,'’][\d.,'’]*\d/g) ?? [];
  if (/^[+-]?\s*\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(numericText.trim()) ||
      /\d\s+[,.'’]\d|\d[,.'’]\s+\d/.test(numericText) ||
      punctuated.some(token => !numberOnly.test(token))) {
    add("SUSPICIOUS_SEPARATORS", "LOW", "Numeric punctuation or digit grouping requires locale or source verification.");
  } else if (combinedValues.test(value) && !noteContext) {
    add("COMBINED_VALUES", "MEDIUM", "Separate numeric tokens or ranges appear in one cell without a recognized compound format.", !context.isHeader);
  } else if (!noteContext) {
    add("AMBIGUOUS_NUMERIC_FORMAT", "LOW", "The numeric-looking text does not match a supported cell format.");
  }
  return findings;
}

function currencyTokenPresent(value: string) {
  return /\b(?:GBP|USD|EUR)\b|[£€$]/i.test(value);
}
