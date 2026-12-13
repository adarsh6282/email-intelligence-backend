import { compareTableRecovery, matchTables, overlap, type Box, type RecoveryCell, type RecoveryTable } from "./table-recovery-comparison";

export type ReconciliationDecision = "KEEP_PRIMARY" | "RECOVERY_CANDIDATE" | "PARTIAL_RECOVERY_CANDIDATE" |
  "MANUAL_REVIEW_REQUIRED" | "UNRESOLVED";

export interface TableAlternative {
  attemptId: string;
  strategy: string;
  tables: RecoveryTable[];
  scopedPrimary: RecoveryTable[];
  issue: string | null;
}

const normalize = (text: string) => text.trim().replace(/[–—−]/g, "-").replace(/\s+/g, " ");
const year = /\b(?:19|20)\d{2}(?:[-/]\d{2,4})?\b/g;
const area = (box: Box) => (box.right - box.left) * (box.bottom - box.top);
const intersectsGrid = (a: RecoveryCell, b: RecoveryCell) =>
  a.row >= 0 && b.row >= 0 && a.column >= 0 && b.column >= 0 &&
  a.row < b.rowEnd && b.row < a.rowEnd && a.column < b.columnEnd && b.column < a.columnEnd;

function matchCells(primary: RecoveryTable, alternative: RecoveryTable) {
  const matches = (cell: RecoveryCell, candidates: RecoveryCell[]) => candidates.filter(other => {
    if (!cell.box || !other.box) return false;
    const shared = overlap(cell.box, other.box);
    return shared / (area(cell.box) + area(other.box) - shared) >= 0.5;
  });
  return primary.cells.flatMap(cell => {
    const candidates = matches(cell, alternative.cells);
    return candidates.length === 1 && matches(candidates[0]!, primary.cells).length === 1
      ? [{ primary: cell, alternative: candidates[0]! }] : [];
  });
}

function associatedYears(table: RecoveryTable, cell: RecoveryCell) {
  return [...new Set(table.cells.filter(header => header !== cell &&
    ((header.columnHeader && header.rowEnd <= cell.row && header.column < cell.columnEnd && cell.column < header.columnEnd) ||
    (header.rowHeader && header.columnEnd <= cell.column && header.row < cell.rowEnd && cell.row < header.rowEnd)))
    .flatMap(header => normalize(header.text).match(year) ?? []))].sort();
}

export function reconcileTable(primary: RecoveryTable, attempts: TableAlternative[], originalImageVerified: boolean) {
  const evidence = attempts.filter(attempt => attempt.issue || attempt.scopedPrimary.some(table => table.id === primary.id)).map(attempt => {
    const invalid = (reason: string) => ({
      attemptId: attempt.attemptId, strategy: attempt.strategy, matched: null, comparison: null,
      matchedCells: 0, changedCells: [], changedYearAssociations: [], partial: [], reason,
    });
    if (attempt.issue) return invalid(attempt.issue);
    const matches = matchTables(attempt.scopedPrimary, attempt.tables);
    const paired = matches.find(match => match.primary.id === primary.id);
    if (!paired) return invalid("No unique corresponding recovered table region.");
    const matched = paired.recovered;
    if (attempt.tables.some(other => other !== matched && (!other.box || (primary.box &&
      overlap(other.box, primary.box) / Math.min(area(other.box), area(primary.box)) >= 0.25)))) {
      return invalid("A second recovered table is unlocated or overlaps the same region.");
    }
    const comparison = compareTableRecovery([primary], [matched]);
    const cells = matchCells(primary, matched);
    const changedYearAssociations = cells.filter(pair =>
      !pair.primary.rowHeader && !pair.primary.columnHeader && /\d/.test(pair.primary.text) &&
      normalize(pair.primary.text) === normalize(pair.alternative.text))
      .flatMap(pair => {
        const before = associatedYears(primary, pair.primary);
        const after = associatedYears(matched, pair.alternative);
        return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ ...pair, before, after }];
      });
    const changedCells = cells.filter(pair => normalize(pair.primary.text) !== normalize(pair.alternative.text) ||
      ["row", "column", "rowEnd", "columnEnd", "rowHeader", "columnHeader"].some(key =>
        pair.primary[key as keyof RecoveryCell] !== pair.alternative[key as keyof RecoveryCell]));
    const stable = cells.filter(pair => normalize(pair.primary.text) &&
      normalize(pair.primary.text) === normalize(pair.alternative.text));
    const partial = [];
    if (originalImageVerified && !changedYearAssociations.length) {
      for (const pair of stable) {
        if ((!pair.primary.columnHeader && pair.alternative.columnHeader ||
            !pair.primary.rowHeader && pair.alternative.rowHeader) && /\p{L}/u.test(pair.primary.text) &&
            !normalize(pair.primary.text).match(year)) {
          partial.push({ kind: "HEADER_ROLE", evidence: [pair],
            reason: "The same non-year label occupies a matching image region and gains a header role. Verify the role visually." });
        }
      }
      // Both cells must survive the boundary change, with stable text and matching image coordinates.
      for (const [index, first] of stable.entries()) {
        for (const second of stable.slice(index + 1)) {
          if (intersectsGrid(first.primary, second.primary) && !intersectsGrid(first.alternative, second.alternative)) {
            partial.push({ kind: "SEPARATED_BOUNDARY", evidence: [first, second],
              reason: "Both overlapping primary cells have unique, unchanged image-aligned counterparts in separate grid positions." });
          }
        }
      }
    }
    return { attemptId: attempt.attemptId, strategy: attempt.strategy, matched, comparison, matchedCells: cells.length,
      changedCells, changedYearAssociations, partial, reason: comparison.reason };
  });

  const matched = evidence.filter(attempt => attempt.comparison);
  const safe = matched.filter(attempt => attempt.comparison?.decision === "IMPROVEMENT_CANDIDATE" &&
    originalImageVerified && !attempt.changedYearAssociations.length);
  const improvement = (attempt: typeof evidence[number]) => {
    const table = attempt.comparison?.tables[0];
    return table ? table.before.anomalyCount - table.after.anomalyCount + table.before.overlaps - table.after.overlaps : 0;
  };
  const financialDifferences = (entry: typeof evidence[number]) => {
    const table = entry.comparison?.tables[0];
    if (!table) return Number.POSITIVE_INFINITY;
    return table.lost.numericValues.length + table.added.numericValues.length +
      table.lost.headers.length + table.added.headers.length + entry.changedYearAssociations.length;
  };
  const stableOrder = (a: typeof evidence[number], b: typeof evidence[number]) =>
    financialDifferences(a) - financialDifferences(b) ||
    b.matchedCells - a.matchedCells || a.attemptId.localeCompare(b.attemptId);
  const full = [...safe].sort((a, b) => improvement(b) - improvement(a) || stableOrder(a, b))[0];
  const partial = matched.filter(attempt => attempt.partial.length)
    .sort((a, b) => b.partial.length - a.partial.length || stableOrder(a, b))[0];
  const review = matched.filter(attempt => attempt.changedYearAssociations.length ||
    attempt.comparison?.decision === "AMBIGUOUS" ||
    (!originalImageVerified && attempt.comparison?.decision === "IMPROVEMENT_CANDIDATE")).sort(stableOrder)[0];
  const decision: ReconciliationDecision = full ? "RECOVERY_CANDIDATE" : partial ? "PARTIAL_RECOVERY_CANDIDATE" :
    !matched.length ? "UNRESOLVED" : review ? "MANUAL_REVIEW_REQUIRED" : "KEEP_PRIMARY";
  const best = full ?? partial ?? review ?? [...matched].sort((a, b) => {
    const score = (entry: typeof evidence[number]) => entry.comparison?.decision === "NO_IMPROVEMENT" ? 1 : 0;
    return score(b) - score(a) || stableOrder(a, b);
  })[0];

  const relativeComparisons = matched.flatMap((a, index) => matched.slice(index + 1).map(b => ({
    fromAttempt: a.attemptId, toAttempt: b.attemptId, comparison: compareTableRecovery([a.matched!], [b.matched!]),
  })));
  const reason = decision === "RECOVERY_CANDIDATE" ? "A mapped alternative improved structure or anomalies without detected evidence loss. Original-image review is required." :
    decision === "PARTIAL_RECOVERY_CANDIDATE" ? "Only the listed image-aligned structural changes warrant review. The alternative table is not eligible for replacement." :
    decision === "UNRESOLVED" ? "No usable alternative could be matched uniquely to this table region." :
    decision === "MANUAL_REVIEW_REQUIRED" ? "Differences in financial evidence, associations, or image provenance require original-image review." :
    "The alternatives showed regression or no supported improvement. Retain the primary extraction and its uncertainty.";
  return { decision, reason, primaryRetained: true, calculationEligible: false, visuallyVerified: false,
    bestCandidateId: full?.attemptId ?? partial?.attemptId ?? null, bestComparedAttemptId: best?.attemptId ?? null,
    evidence, relativeComparisons };
}
