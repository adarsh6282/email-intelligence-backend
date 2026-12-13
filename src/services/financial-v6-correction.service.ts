import { extractTableUnit, isDescriptiveHeader, isDescriptivePercentage, isNoteReference } from "../utils/financial-context-v6";
import { parseFinancialValue } from "../utils/financial-parser";
import type { TableFinding } from "../utils/table-anomaly";
import { FinancialDecimal, V6, type EvidenceUnit, type FinancialV6Record } from "../utils/financial-v6-evidence";

const unitUnresolved = "Currency or measurement unit unresolved";
const validComplexTypes: Partial<Record<TableFinding["type"], string>> = {
  NUMERIC_RANGE: "RANGE",
  COMPOUND_FINANCIAL_RANGE: "COMPOUND_RANGE",
  COMPOUND_FINANCIAL_AMOUNT: "COMPOUND_AMOUNT",
  MULTIPLE_NOTE_REFERENCES: "NOTE_REFERENCE",
  FOOTNOTED_CURRENCY_DECLARATION: "UNIT_DECLARATION",
};

export class FinancialV6CorrectionService {
  derive(parent: FinancialV6Record, source: EvidenceUnit, peers: EvidenceUnit[], pageFootnotes: EvidenceUnit[],
    findings: TableFinding[], overlappingPeer: boolean,
  ) {
    const record: FinancialV6Record = {
      ...parent, revision: V6, scaledValue: null,
      rowHeaders: [...parent.rowHeaders], headerUnitIds: [...parent.headerUnitIds], contextUnitIds: [...parent.contextUnitIds],
    };
    const changes = { rowHeadersRecovered: 0, noteReferencesResolved: 0, currencyResolved: 0, quartileCorrections: 0 };
    const reasons = new Set(parent.reviewReasons);
    const raw = parent.rawValue.trim();
    const anomalies = findings.filter(finding => finding.severity !== "INFO");
    const complex = findings.find(finding => finding.severity === "INFO" && validComplexTypes[finding.type]);
    const simpleNote = parent.columnHeaders.some(isNoteReference) && /^\d+$/.test(raw);
    const eligible = parent.status === "CANDIDATE" || parent.status === "NEEDS_REVIEW";

    if (eligible && source.rowStart !== null && source.columnStart !== null && source.columnEnd !== null &&
        source.pageNumbers.length === 1 && !record.rowHeaders.length) {
      const descriptors = peers.filter(cell => cell.isColumnHeader && !cell.needsReview && cell.columnEnd !== null &&
        cell.columnEnd <= source.columnStart! && cell.rowEnd !== null && cell.rowEnd <= source.rowStart! &&
        isDescriptiveHeader(cell.rawText ?? ""));
      const nearest = descriptors.filter(header => !descriptors.some(other => other.columnStart === header.columnStart &&
        other.columnEnd === header.columnEnd && other.rowEnd! > header.rowEnd!));
      const labels = nearest.map(header => peers.filter(cell => cell.rowStart === source.rowStart &&
        cell.rowEnd === source.rowEnd && cell.columnStart === header.columnStart && cell.columnEnd === header.columnEnd &&
        !cell.isColumnHeader && !cell.needsReview && /\p{L}/u.test(cell.rawText ?? "")));
      if (labels.length && labels.every(matches => matches.length === 1)) {
        record.rowHeaders.push(...labels.map(matches => matches[0]!.rawText!));
        record.contextUnitIds.push(...labels.map(matches => matches[0]!.id), ...nearest.map(header => header.id));
        reasons.delete("Row heading unresolved");
        changes.rowHeadersRecovered++;
      }
    }

    if (simpleNote || complex?.type === "MULTIPLE_NOTE_REFERENCES") {
      if (record.measurementType !== "NOTE_REFERENCE") changes.noteReferencesResolved++;
      record.measurementType = "NOTE_REFERENCE";
      record.currency = null;
      record.scale = null;
      record.isPercentage = false;
      reasons.delete(unitUnresolved);
    }

    if (eligible && !complex && !simpleNote && record.measurementType === "UNKNOWN" &&
        source.columnStart !== null && source.columnStart > 0 && source.rowStart !== null &&
        record.numericValue !== null && record.columnHeaders.some(header =>
          /pension benefits|salary|remuneration|bonuses|amount|cost|revenue/i.test(header) && !/%/.test(header))) {
      const declarations = peers.flatMap(cell => {
        if (cell.columnStart !== 0 || cell.rowEnd === null || cell.rowEnd > source.rowStart! || cell.needsReview ||
            !peers.some(other => other.rowStart === cell.rowStart && other.isColumnHeader)) return [];
        const unit = extractTableUnit(cell.rawText ?? "");
        if (!unit) return [];
        const matches = unit.footnote ? pageFootnotes.filter(footnote => !footnote.needsReview &&
          new RegExp("^" + unit.footnote + "\\s").test(footnote.rawText?.trim() ?? "")) : [];
        if (unit.footnote && matches.length !== 1) return [];
        return [{ cell, unit, footnote: matches[0] }];
      });
      if (declarations.length === 1) {
        const { cell, unit, footnote } = declarations[0]!;
        record.measurementType = "MONETARY";
        record.currency = unit.currency;
        record.scale = unit.scale;
        record.isPercentage = false;
        record.contextUnitIds.push(cell.id);
        if (footnote) record.contextUnitIds.push(footnote.id);
        reasons.delete(unitUnresolved);
        changes.currencyResolved++;
      }
    }

    // Use the raw scalar only to validate the V5 value, never to split combined numbers.
    const parsed = (raw.match(/\d/g)?.length ?? 0) <= 58 ? parseFinancialValue(raw) : null;
    if (eligible && !complex && !simpleNote && record.columnHeaders.some(isDescriptivePercentage)) {
      const otherHeaders = record.columnHeaders.filter(header => !isDescriptivePercentage(header));
      const conflicting = otherHeaders.some(header => /[%£€$]|\b(?:GBP|USD|EUR)\b/i.test(header));
      if (!conflicting && parsed?.kind === "NUMERIC" && !parsed.isPercentage && parsed.currency) {
        record.measurementType = "MONETARY";
        record.currency = parsed.currency;
        record.scale = parsed.scale;
        record.isPercentage = false;
        for (const reason of [unitUnresolved, "Conflicting measurement and currency context",
          "Conflicting currency and percentage units", "Unit scale assumed to be one"]) reasons.delete(reason);
        changes.quartileCorrections++;
      } else if (!conflicting && record.rowHeaders.some(header => /^ratio$/i.test(header.trim())) &&
                 /^\d+(?:\.\d+)?$/.test(raw)) {
        record.measurementType = "RATIO";
        record.currency = null;
        record.scale = null;
        record.isPercentage = false;
        reasons.delete(unitUnresolved);
        changes.quartileCorrections++;
      }
      if (changes.quartileCorrections) reasons.add("Quartile year mapping requires verification");
    } else if (eligible && !complex && !simpleNote && record.measurementType === "UNKNOWN" &&
               parsed?.kind === "NUMERIC" && parsed.currency && !parsed.isPercentage && !record.isPercentage &&
               !record.columnHeaders.some(header => /%|\bpercent(?:age)?\b/i.test(header)) &&
               (!record.currency || record.currency === parsed.currency)) {
      record.measurementType = "MONETARY";
      record.currency = parsed.currency;
      record.scale = record.scale ?? parsed.scale;
      reasons.delete(unitUnresolved);
      changes.currencyResolved++;
    }

    if (eligible && !complex && !simpleNote && parsed?.kind === "NUMERIC" && parsed.isPercentage) {
      if (parsed.currency || record.currency || record.measurementType === "MONETARY") {
        reasons.add("Explicit percentage conflicts with monetary context");
      }
      record.measurementType = "PERCENTAGE";
      record.currency = null;
      record.scale = null;
      record.isPercentage = true;
    }

    if (complex) {
      record.measurementType = validComplexTypes[complex.type]!;
      record.numericValue = null;
      record.scale = null;
      record.isPercentage = false;
      record.status = "NON_NUMERIC";
    } else if (simpleNote || ["NOTE_REFERENCE", "PAGE_REFERENCE"].includes(record.measurementType)) {
      record.numericValue = null;
      record.scale = null;
      record.isPercentage = false;
    } else if (record.numericValue !== null && (parsed?.numericValue === null || !parsed ||
        !/^-?\d+(?:\.\d+)?$/.test(record.numericValue) ||
        !new FinancialDecimal(record.numericValue).eq(parsed.numericValue))) {
      record.numericValue = null;
      reasons.add("V5 numeric value does not match a supported primary scalar");
    }

    for (const anomaly of anomalies) reasons.add("Extraction anomaly " + anomaly.type + ": " + anomaly.reason);
    if (overlappingPeer) reasons.add("Primary table boundary remains unresolved: grid slots overlap another extracted cell");
    if (anomalies.some(anomaly => anomaly.type !== "MERGED_CELL_BOUNDARY")) record.numericValue = null;
    if (source.needsReview && eligible) reasons.add("Source cell requires review");
    if (eligible && (!source.parentSourceKey || source.pageNumbers.length !== 1 ||
        source.rowStart === null || source.columnStart === null || source.columnEnd === null)) {
      reasons.add("Table cell coordinates or physical page are unresolved");
    }

    const reference = ["NOTE_REFERENCE", "PAGE_REFERENCE"].includes(record.measurementType);
    if (eligible && !reference && !complex && record.numericValue === null) reasons.add("Numeric value unavailable");
    if (eligible && record.measurementType === "MONETARY" &&
        (!record.currency || !record.scale || !/^\d+(?:\.\d+)?$/.test(record.scale) ||
          !new FinancialDecimal(record.scale).gt(0) || record.isPercentage)) reasons.add("Monetary scaling context is unresolved");

    if (anomalies.length || overlappingPeer) record.status = "NEEDS_REVIEW";
    else if (eligible && !complex) record.status = reasons.size ? "NEEDS_REVIEW" : "CANDIDATE";
    if (record.status === "CANDIDATE" && record.measurementType === "MONETARY" && record.numericValue !== null) {
      record.scaledValue = new FinancialDecimal(record.numericValue).times(record.scale!).toFixed();
    }
    record.reviewReasons = [...reasons].sort();
    record.contextUnitIds = [...new Set(record.contextUnitIds)];
    return { record, changes };
  }
}
