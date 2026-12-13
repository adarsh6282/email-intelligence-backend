import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import type { FinancialCell, SourceUnit, TableContinuation } from "../generated/prisma/client";
import { ACTIVATABLE_FINANCIAL_REVISION, FINANCIAL_BASELINE_REVISION } from "../config/financial";

export const V5 = FINANCIAL_BASELINE_REVISION;
export const V6 = ACTIVATABLE_FINANCIAL_REVISION;
export const V6_ALGORITHM = "v6-derived-from-persisted-v5.1";
export const FinancialDecimal = Decimal.clone({ precision: 100 });
export type FinancialV6Record = Omit<FinancialCell, "id" | "createdAt">;
export type EvidenceUnit = Pick<SourceUnit, "id" | "batchId" | "sourceKey" | "parentSourceKey" | "type" |
  "label" | "rawText" | "pageNumbers" | "rowStart" | "rowEnd" | "columnStart" | "columnEnd" |
  "isRowHeader" | "isColumnHeader" | "needsReview" | "reviewReasons"> &
  { batch: { documentId: string; rawSha256: string | null } };
type Continuation = Pick<TableContinuation, "documentId" | "previousTableId" | "nextTableId" |
  "previousPage" | "nextPage" | "previousBatchHash" | "nextBatchHash" | "status">;

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export function canonical(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => {
    return item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item;
  });
}

export function financialPayload({ id: _id, createdAt: _createdAt, ...record }: FinancialCell): FinancialV6Record {
  return record;
}

export function revisionHash(records: readonly { sourceUnitId: string }[]) {
  return sha256(canonical([...records].sort((a, b) => a.sourceUnitId.localeCompare(b.sourceUnitId))));
}

export const isDataCell = (unit: Pick<EvidenceUnit, "type" | "isRowHeader" | "isColumnHeader">) =>
  unit.type === "TABLE_CELL" && !unit.isRowHeader && !unit.isColumnHeader;
export const tableKey = (batchId: string, table: string) => JSON.stringify([batchId, table]);

export function tablePageKey(unit: EvidenceUnit) {
  return unit.parentSourceKey && unit.pageNumbers.length === 1
    ? JSON.stringify([unit.batchId, unit.parentSourceKey, unit.pageNumbers[0]]) : null;
}

function samePages(a: number[], b: number[]) {
  return a.length === b.length && a.every((page, index) => page === b[index]);
}

function isPrimaryTable(unit: EvidenceUnit | undefined, doc: string, page: number, hash: string) {
  return unit?.type === "TABLE" && unit.batch.documentId === doc && unit.batch.rawSha256 === hash &&
    samePages(unit.pageNumbers, [page]);
}

export function indexFinancialEvidence(units: EvidenceUnit[], continuations: Continuation[]) {
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const tables = new Map<string, EvidenceUnit>();
  for (const unit of units) {
    if (unit.type === "TABLE") tables.set(tableKey(unit.batchId, unit.sourceKey), unit);
  }
  const confirmed = new Set<string>();
  for (const link of continuations) {
    const previous = byId.get(link.previousTableId);
    const next = byId.get(link.nextTableId);
    if (link.status === "CONFIRMED" && link.nextPage === link.previousPage + 1 &&
        isPrimaryTable(previous, link.documentId, link.previousPage, link.previousBatchHash) &&
        isPrimaryTable(next, link.documentId, link.nextPage, link.nextBatchHash)) {
      confirmed.add(JSON.stringify([link.previousTableId, link.nextTableId]));
    }
  }
  return { byId, tables, confirmed, dataCells: units.filter(isDataCell) };
}

type EvidenceIndex = ReturnType<typeof indexFinancialEvidence>;

export function validateRecordEvidence(record: FinancialV6Record, source: EvidenceUnit, evidence: EvidenceIndex) {
  const sourceTable = source.parentSourceKey ? evidence.tables.get(tableKey(source.batchId, source.parentSourceKey)) : undefined;
  if (!isDataCell(source) || !sourceTable || !source.batch.rawSha256 ||
      source.pageNumbers.some(page => !sourceTable.pageNumbers.includes(page)) ||
      record.extractionHash !== source.batch.rawSha256 || record.rawValue !== (source.rawText ?? "") ||
      !samePages(record.pageNumbers, source.pageNumbers)) {
    throw new Error("Primary financial source mismatch for " + record.sourceUnitId);
  }
  for (const [role, ids] of [["header", record.headerUnitIds], ["context", record.contextUnitIds]] as const) {
    for (const id of ids) {
      const ref = evidence.byId.get(id);
      if (!ref || ref.id === source.id || ref.batch.documentId !== source.batch.documentId ||
          (role === "header" && (ref.type !== "TABLE_CELL" || (!ref.isRowHeader && !ref.isColumnHeader)))) {
        throw new Error("Invalid " + role + " evidence " + id + " for " + source.id);
      }
      const refParent = ref.type === "TABLE" ? ref.sourceKey : ref.parentSourceKey;
      const sameTable = source.batchId === ref.batchId && refParent === source.parentSourceKey;
      if (sameTable && samePages(source.pageNumbers, ref.pageNumbers)) continue;
      if (role === "context" && ref.type === "TEXT" && source.batchId === ref.batchId &&
          source.pageNumbers.length === 1 && samePages(source.pageNumbers, ref.pageNumbers)) continue;
      const refTable = refParent ? evidence.tables.get(tableKey(ref.batchId, refParent)) : undefined;
      if (refTable && sourceTable && samePages(ref.pageNumbers, refTable.pageNumbers) &&
          samePages(source.pageNumbers, sourceTable.pageNumbers) &&
          evidence.confirmed.has(JSON.stringify([refTable.id, sourceTable.id]))) continue;
      throw new Error("Unconfirmed cross-table or cross-page " + role + " evidence " + id + " for " + source.id);
    }
  }
}

export function validateFinancialRevision(records: FinancialV6Record[], evidence: EvidenceIndex, revision: string, allowEmpty = false) {
  const ids = new Set<string>();
  for (const record of records) {
    if (ids.has(record.sourceUnitId)) throw new Error("Duplicate financial source " + record.sourceUnitId);
    ids.add(record.sourceUnitId);
    const source = evidence.byId.get(record.sourceUnitId);
    if (!source || record.revision !== revision) throw new Error("Invalid " + revision + " financial source " + record.sourceUnitId);
    validateRecordEvidence(record, source, evidence);
    if (revision !== V6) continue;
    if (record.status === "CANDIDATE" && record.reviewReasons.length) throw new Error("Candidate carries unresolved review reasons");
    if (record.scaledValue !== null || (record.status === "CANDIDATE" && record.measurementType === "MONETARY")) {
      const { numericValue, scale, scaledValue } = record;
      if (record.status !== "CANDIDATE" || record.measurementType !== "MONETARY" || record.isPercentage ||
          !record.currency || numericValue === null || scale === null || scaledValue === null ||
          !/^-?\d+(?:\.\d+)?$/.test(numericValue) || !/^\d+(?:\.\d+)?$/.test(scale) ||
          !new FinancialDecimal(scale).gt(0) || !new FinancialDecimal(numericValue).times(scale).eq(scaledValue)) {
        throw new Error("Invalid or uncertain monetary scaling for " + source.id);
      }
    }
  }
  if ((!allowEmpty && !evidence.dataCells.length) || ids.size !== evidence.dataCells.length ||
      evidence.dataCells.some(source => !ids.has(source.id))) {
    throw new Error("Incomplete " + revision + " coverage: " + ids.size + " records for " + evidence.dataCells.length + " primary table data cells");
  }
}
