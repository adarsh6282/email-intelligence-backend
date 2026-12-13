import { tableKey, V6, type EvidenceUnit, type FinancialV6Record } from "./financial-v6-evidence";

type ReviewSource = Pick<EvidenceUnit, "id" | "batchId" | "sourceKey" | "parentSourceKey" | "pageNumbers" | "needsReview">;

export function financialRetrievalPolicy(
  sources: ReadonlyMap<string, ReviewSource>,
  checkedPages: ReadonlySet<number>,
  continuations: readonly { status: string; previousTableId: string; nextTableId: string }[],
) {
  const unresolvedTables = new Set<string>();
  for (const continuation of continuations) {
    if (continuation.status !== "PENDING_REVIEW") continue;
    for (const id of [continuation.previousTableId, continuation.nextTableId]) {
      const table = sources.get(id);
      if (table) unresolvedTables.add(tableKey(table.batchId, table.sourceKey));
    }
  }

  return (record: FinancialV6Record) => {
    const sourceIds = [...new Set([record.sourceUnitId, ...record.headerUnitIds, ...record.contextUnitIds])];
    const reviewReasons = new Set(record.reviewReasons);
    let evidenceNeedsReview = false;
    for (const id of sourceIds) {
      const source = sources.get(id);
      if (!source || source.needsReview) {
        reviewReasons.add("Financial source or associated context requires review");
        evidenceNeedsReview = true;
      }
      if (!source?.pageNumbers.length || source.pageNumbers.some(page => !checkedPages.has(page))) {
        reviewReasons.add("Financial source or associated context is on an unresolved page");
        evidenceNeedsReview = true;
      }
    }
    const source = sources.get(record.sourceUnitId);
    if (source?.parentSourceKey && unresolvedTables.has(tableKey(source.batchId, source.parentSourceKey))) {
      reviewReasons.add("Primary financial table has an unconfirmed continuation");
      evidenceNeedsReview = true;
    }
    const normalizedMonetaryCandidate = record.revision === V6 && record.status === "CANDIDATE" &&
      record.measurementType === "MONETARY" && !record.isPercentage && record.currency &&
      record.numericValue !== null && record.scale !== null && !reviewReasons.size
      ? record.scaledValue : null;
    return {
      sourceIds,
      reviewReasons: [...reviewReasons],
      needsReview: evidenceNeedsReview || record.status === "NEEDS_REVIEW" || record.status === "MISSING",
      normalizedMonetaryCandidate,
      // Candidate normalization and provenance do not constitute independent approval to calculate.
      verifiedCalculationInput: false as const,
    };
  };
}

export function financialChunkCell(record: FinancialV6Record, policy: ReturnType<ReturnType<typeof financialRetrievalPolicy>>) {
  const evidence = {
    sourceUnitId: record.sourceUnitId,
    extractionHash: record.extractionHash,
    rawValue: record.rawValue,
    pageNumbers: record.pageNumbers,
    headerUnitIds: record.headerUnitIds,
    contextUnitIds: record.contextUnitIds,
    revision: record.revision,
    measurementType: record.measurementType,
    tableKind: record.tableKind,
    isPercentage: record.isPercentage,
    rowHeaders: record.rowHeaders,
    columnHeaders: record.columnHeaders,
    currency: record.currency,
    scale: record.scale,
    status: record.status,
    reviewReasons: policy.reviewReasons,
    calculationStatus: policy.normalizedMonetaryCandidate === null ? "RESTRICTED" : "NORMALIZED_CANDIDATE",
    verifiedCalculationInput: policy.verifiedCalculationInput,
  };
  const text = [
    `Row: ${record.rowHeaders.join(" / ") || "Unresolved"}`,
    `Column: ${record.columnHeaders.join(" / ") || "Unresolved"}`,
    `Original value: ${record.rawValue || "[empty]"}`,
    `Measurement: ${record.measurementType}`,
    `Currency: ${record.currency ?? "Unspecified"}`,
    `Scale: ${record.scale ?? "Unspecified"}`,
    `Status: ${record.status}`,
    ...(policy.reviewReasons.length ? [`Review reasons: ${policy.reviewReasons.join("; ")}`] : []),
    ...(policy.normalizedMonetaryCandidate !== null
      ? [`Candidate normalized value: ${policy.normalizedMonetaryCandidate}`]
      : ["Calculation use: restricted"]),
  ].join(" | ");
  return { text, evidence };
}
