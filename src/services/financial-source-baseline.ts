import { extractTableUnit } from "../utils/financial-context-v6";
import { parseFinancialValue } from "../utils/financial-parser";
import { tablePageKey, type EvidenceUnit, type FinancialV6Record } from "../utils/financial-v6-evidence";
import { FinancialCleaningService } from "./financial-cleaning.service";

export const SOURCE_BASELINE = "primary-source-baseline-v1";
export const SOURCE_V6_ALGORITHM = "financial-v6-from-primary-source-v1";

/** Derive a reproducible input for V6 without persisting a legacy revision. */
export function deriveSourceBaseline(units: readonly EvidenceUnit[]): FinancialV6Record[] {
  const tables = new Map<string, EvidenceUnit[]>();
  for (const unit of units) {
    if (unit.type !== "TABLE_CELL") continue;
    const key = tablePageKey(unit);
    if (!key || !unit.batch.rawSha256) throw new Error("Table cell is missing unambiguous primary provenance");
    const peers = tables.get(key) ?? [];
    peers.push(unit);
    tables.set(key, peers);
  }
  const cleaner = new FinancialCleaningService();
  return [...tables.values()].flatMap(peers => {
    const byId = new Map(peers.map(cell => [cell.id, cell]));
    return cleaner.normalizeCells(peers, peers[0].batch.rawSha256!).map(row => {
      const cell = byId.get(row.sourceUnitId)!;
      // Only a single explicit, unfootnoted table declaration in the header area can set scale.
      const declarations = peers.filter(peer => peer.columnStart === 0 && peer.rowEnd !== null &&
        (peer.rowEnd <= (cell.rowStart ?? -1)) && !peer.needsReview &&
        peers.some(header => header.rowStart === peer.rowStart && header.isColumnHeader))
        .flatMap(peer => {
          const unit = extractTableUnit(peer.rawText ?? "");
          return unit && !unit.footnote ? [{ id: peer.id, ...unit }] : [];
        });
      const note = row.columnHeaders.some(header => /^\s*notes?\s*$/i.test(header)) && /^\d+$/.test(row.rawValue.trim());
      const context = declarations.length === 1 && !note ? declarations[0] : null;
      const parsed = parseFinancialValue(row.rawValue, [...row.rowHeaders, ...row.columnHeaders,
        ...(context ? [byId.get(context.id)!.rawText!] : [])]);
      const previousParse = parseFinancialValue(row.rawValue, [...row.rowHeaders, ...row.columnHeaders]);
      const structural = row.reviewReasons.filter(reason => !previousParse.reviewReasons.includes(reason));
      const reasons = [...new Set([...structural, ...cell.reviewReasons, ...parsed.reviewReasons,
        ...(declarations.length > 1 ? ["Multiple table unit declarations require review"] : []),
        ...(cell.needsReview ? ["Source cell requires review"] : [])])].sort();
      const status = parsed.kind === "MISSING" ? "MISSING" : parsed.kind === "NON_NUMERIC" ? "NON_NUMERIC" :
        reasons.length ? "NEEDS_REVIEW" : "CANDIDATE";
      return { ...row, revision: SOURCE_BASELINE, status, reviewReasons: reasons, contextUnitIds: context ? [context.id] : [],
        tableKind: "UNKNOWN", measurementType: note ? "NOTE_REFERENCE" : parsed.isPercentage ? "PERCENTAGE" :
          parsed.currency ? "MONETARY" : parsed.kind === "NON_NUMERIC" ? "TEXT" : "UNKNOWN",
        currency: note ? null : parsed.currency, scale: note ? null : parsed.scale,
        numericValue: note ? null : parsed.numericValue, scaledValue: status === "CANDIDATE" && !note ? parsed.scaledValue : null,
        isPercentage: !note && parsed.isPercentage };
    });
  });
}
