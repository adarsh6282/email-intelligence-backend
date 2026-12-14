import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { artifactPath } from "../config/workspace-profile";
import { prisma } from "../config/database";
import type { Prisma } from "../generated/prisma/client";
import { FinancialV6Repository, financialScope, verifyImmutableRevision } from "../repositories/financial-v6.repository";
import { canonical, financialPayload, indexFinancialEvidence, revisionHash, sha256, tablePageKey,
  V5, V6, V6_ALGORITHM, validateFinancialRevision, type EvidenceUnit, type FinancialV6Record } from "../utils/financial-v6-evidence";
import { FinancialV6CorrectionService } from "./financial-v6-correction.service";
import { TableAnomalyService } from "./table-anomaly.service";
import { deriveSourceBaseline, SOURCE_BASELINE, SOURCE_V6_ALGORITHM } from "./financial-source-baseline";

const snapshotOptions = { timeout: 120_000, isolationLevel: "RepeatableRead" } as const;
const scope = (emailId: string) => ({ attachment: { emailId } });
const configuration = {
  arithmeticPrecision: 100,
  diagnosticInputRevision: V5,
  recoveryPolicy: "primary-only; exact cell findings and overlap peers; no recovery promotion",
  continuationPolicy: "confirmed adjacent pages and matching extraction hashes",
};

async function readSnapshot(db: Prisma.TransactionClient, emailId: string, fromSources = false) {
  const documents = await db.document.findMany({
    where: scope(emailId), orderBy: { id: "asc" },
    select: { id: true, totalPages: true, sourceSha256: true,
      pages: { select: { pageNumber: true, extractionStatus: true, extractionBatchId: true }, orderBy: { pageNumber: "asc" } },
      extractionBatches: { select: {
        id: true, startPage: true, endPage: true, rawJson: true, rawSha256: true, status: true, normalizationVersion: true, normalizedAt: true,
      }, orderBy: { startPage: "asc" } } },
  });
  if (!documents.length) throw new Error("No primary documents for this email");
  const batches = new Map<string, string>();
  const batchRanges = new Map<string, { start: number; end: number }>();
  const primary = documents.map(document => {
    if (document.pages.length !== document.totalPages || !document.totalPages ||
        document.pages.some((page, index) => page.pageNumber !== index + 1 || page.extractionStatus !== "EXTRACTED" || !page.extractionBatchId)) {
      throw new Error("Incomplete primary physical page coverage for " + document.id);
    }
    const sourceBatches = document.extractionBatches.map(batch => {
      if (!batch.rawJson || !batch.rawSha256 || batch.status !== "COMPLETE" || !batch.normalizedAt ||
          !batch.normalizationVersion || sha256(batch.rawJson) !== batch.rawSha256) {
        throw new Error("Invalid primary extraction batch " + batch.id);
      }
      const expected = document.pages.filter(page => page.extractionBatchId === batch.id).map(page => page.pageNumber);
      const raw = JSON.parse(batch.rawJson) as { status?: string; document?: { json_content?: { pages?: object } } };
      const extracted = Object.keys(raw.document?.json_content?.pages ?? {}).map(Number).sort((a, b) => a - b);
      if (raw.status !== "success" || expected.length !== batch.endPage - batch.startPage + 1 ||
          expected.some((page, index) => page !== batch.startPage + index) || canonical(expected) !== canonical(extracted)) {
        throw new Error("Primary extraction page coverage mismatch for " + batch.id);
      }
      batches.set(batch.id, batch.rawSha256);
      batchRanges.set(batch.id, { start: batch.startPage, end: batch.endPage });
      return { id: batch.id, extractionHash: batch.rawSha256, startPage: batch.startPage,
        endPage: batch.endPage, normalizationVersion: batch.normalizationVersion };
    });
    if (document.pages.some(page => !batches.has(page.extractionBatchId!))) throw new Error("A page is missing its primary extraction batch");
    return { documentId: document.id, sourceSha256: document.sourceSha256, physicalPages: document.totalPages, batches: sourceBatches };
  });

  const sourceUnits = await db.sourceUnit.findMany({
    where: { batch: { document: scope(emailId) } }, orderBy: { id: "asc" },
    select: { id: true, batchId: true, sourceKey: true, parentSourceKey: true, type: true, label: true,
      rawText: true, pageNumbers: true, rowStart: true, rowEnd: true, columnStart: true, columnEnd: true,
      isRowHeader: true, isColumnHeader: true, needsReview: true, reviewReasons: true,
      batch: { select: { documentId: true, rawSha256: true } } },
  });
  for (const unit of sourceUnits) {
    const range = batchRanges.get(unit.batchId);
    if (!range || unit.pageNumbers.some(page => !Number.isSafeInteger(page) || page < range.start || page > range.end)) {
      throw new Error("Source unit has invalid physical page provenance: " + unit.id);
    }
  }
  const continuations = await db.tableContinuation.findMany({
    where: { document: scope(emailId) }, orderBy: { id: "asc" },
    select: { documentId: true, previousTableId: true, nextTableId: true, previousPage: true, nextPage: true,
      previousBatchHash: true, nextBatchHash: true, status: true, revision: true, evidenceJson: true },
  });
  const evidence = indexFinancialEvidence(sourceUnits, continuations);
  const parentRevision = fromSources ? SOURCE_BASELINE : V5;
  const storedParents = fromSources ? null :
    await db.financialCell.findMany({ where: financialScope(emailId, V5), orderBy: { sourceUnitId: "asc" } });
  const parentRecords = storedParents ? storedParents.map(financialPayload) : deriveSourceBaseline(sourceUnits);
  validateFinancialRevision(parentRecords, evidence, parentRevision, fromSources);

  const recoveryAttempts = await db.pageRecovery.findMany({
    where: { page: { document: scope(emailId) }, metadata: { path: ["revision"], equals: "targeted-table-recovery-v1" } },
    orderBy: { id: "asc" },
    select: { id: true, status: true, variantKey: true, imageSha256: true, rawSha256: true, rawJson: true,
      metadata: true, page: { select: { pageNumber: true, documentId: true, extractionBatchId: true } } },
  });
  const recoveryEvidence = recoveryAttempts.map(({ rawJson, metadata, page, ...attempt }) => {
    const claims = metadata as { sourceSha256?: string; primaryExtractionHash?: string; documentId?: string; physicalPageNumber?: number };
    const doc = primary.find(source => source.documentId === page.documentId);
    if (!doc || claims.documentId !== page.documentId || claims.physicalPageNumber !== page.pageNumber ||
        claims.sourceSha256 !== doc.sourceSha256 || claims.primaryExtractionHash !== batches.get(page.extractionBatchId ?? "") ||
        (attempt.status === "COMPLETE" && (!rawJson || sha256(rawJson) !== attempt.rawSha256))) {
      throw new Error("Recovery evidence integrity failed for " + attempt.id);
    }
    return { ...attempt, documentId: page.documentId, physicalPageNumber: page.pageNumber,
      primaryExtractionHash: claims.primaryExtractionHash, disposition: "REVIEW_EVIDENCE_ONLY" };
  });

  return { sourceUnits, parentRecords, evidence, manifestInputs: {
    emailId, parentRevision, revision: V6, algorithm: fromSources ? SOURCE_V6_ALGORITHM : V6_ALGORITHM,
    configuration: fromSources ? { ...configuration, diagnosticInputRevision: SOURCE_BASELINE } : configuration, primary,
    sourceEvidenceHash: sha256(canonical(sourceUnits)), continuationEvidenceHash: sha256(canonical(continuations)),
    parentHash: revisionHash(storedParents ?? parentRecords), recoveryEvidence,
  } };
}

function formatCounts(records: FinancialV6Record[]) {
  const counts = { total: records.length, candidates: 0, needsReview: 0, missing: 0, nonNumeric: 0 };
  for (const record of records) {
    if (record.status === "CANDIDATE") counts.candidates++;
    if (record.status === "NEEDS_REVIEW") counts.needsReview++;
    if (record.status === "MISSING") counts.missing++;
    if (record.status === "NON_NUMERIC") counts.nonNumeric++;
  }
  return counts;
}

function summarize(parent: FinancialV6Record[], current: FinancialV6Record[], fromSources = false) {
  const baseline = new Map(parent.map(record => [record.sourceUnitId, record.status]));
  const reasons = new Map<string, number>();
  let newlyResolved = 0;
  let downgraded = 0;
  let newlyFlaggedAnomalies = 0;
  let anomalyReview = 0;
  for (const record of current) {
    const prior = baseline.get(record.sourceUnitId);
    if (record.status === "CANDIDATE" && prior !== "CANDIDATE") newlyResolved++;
    if (prior === "CANDIDATE" && record.status !== "CANDIDATE") downgraded++;
    if (record.reviewReasons.some(reason => reason.startsWith("Extraction anomaly ") || reason.startsWith("Primary table boundary remains unresolved"))) {
      anomalyReview++;
      if (prior !== "NEEDS_REVIEW") newlyFlaggedAnomalies++;
    }
    if (record.status === "NEEDS_REVIEW") {
      for (const reason of record.reviewReasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  return {
    ...(fromSources ? { sourceBaseline: formatCounts(parent) } : { v5: formatCounts(parent) }),
    v6: formatCounts(current), newlyResolved, downgraded, newlyFlaggedAnomalies, anomalyReview,
    invalidEvidenceReferences: 0, duplicates: current.length - new Set(current.map(record => record.sourceUnitId)).size,
    reviewReasons: [...reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, count]) => ({ reason, count })),
  };
}

async function prepare(db: Prisma.TransactionClient, emailId: string, fromSources = false) {
  const snapshot = await readSnapshot(db, emailId, fromSources);
  const diagnostics = await new TableAnomalyService().inspect(emailId, db, snapshot.manifestInputs.parentRevision,
    fromSources ? new Map(snapshot.parentRecords.map(record => [record.sourceUnitId, record])) : undefined);
  const bySource = new Map(diagnostics.cells.map(cell => [cell.sourceUnitId, cell]));
  const overlaps = new Set(diagnostics.cells.filter(cell => cell.findings.some(finding => finding.type === "MERGED_CELL_BOUNDARY"))
    .flatMap(cell => cell.overlappingCellIds));
  const peers = new Map<string, EvidenceUnit[]>();
  const footnotes = new Map<string, EvidenceUnit[]>();
  for (const unit of snapshot.sourceUnits) {
    const key = tablePageKey(unit);
    if (unit.type === "TABLE_CELL" && key) {
      const table = peers.get(key) ?? [];
      table.push(unit);
      peers.set(key, table);
    }
    if (unit.type === "TEXT" && unit.label === "footnote" && unit.pageNumbers.length === 1) {
      const pageKey = JSON.stringify([unit.batchId, unit.pageNumbers[0]]);
      const list = footnotes.get(pageKey) ?? [];
      list.push(unit);
      footnotes.set(pageKey, list);
    }
  }
  const correction = new FinancialV6CorrectionService();
  const changes = { rowHeadersRecovered: 0, noteReferencesResolved: 0, currencyResolved: 0, quartileCorrections: 0 };
  const records = snapshot.parentRecords.map(parent => {
    const unit = snapshot.evidence.byId.get(parent.sourceUnitId)!;
    const diagnostic = bySource.get(unit.id);
    if (diagnostic && (diagnostic.batchId !== unit.batchId || diagnostic.documentId !== unit.batch.documentId ||
        diagnostic.tableSourceKey !== unit.parentSourceKey || canonical(diagnostic.pageNumbers) !== canonical(unit.pageNumbers) ||
        diagnostic.coordinates.rowStart !== unit.rowStart || diagnostic.coordinates.rowEnd !== unit.rowEnd ||
        diagnostic.coordinates.columnStart !== unit.columnStart || diagnostic.coordinates.columnEnd !== unit.columnEnd ||
        diagnostic.findings.some(finding => finding.rawValue !== parent.rawValue))) {
      throw new Error("Anomaly evidence does not match primary source coordinates for " + unit.id);
    }
    const key = tablePageKey(unit);
    const { record, changes: applied } = correction.derive(parent, unit, key ? peers.get(key) ?? [] : [],
      footnotes.get(JSON.stringify([unit.batchId, unit.pageNumbers[0]])) ?? [], diagnostic?.findings ?? [], overlaps.has(unit.id));
    if ((record.status === "CANDIDATE" || record.status === "NEEDS_REVIEW") &&
        [...record.headerUnitIds, ...record.contextUnitIds].some(id => snapshot.evidence.byId.get(id)?.needsReview)) {
      record.status = "NEEDS_REVIEW";
      record.scaledValue = null;
      record.reviewReasons = [...new Set([...record.reviewReasons, "Associated financial context requires review"])].sort();
    }
    changes.rowHeadersRecovered += applied.rowHeadersRecovered;
    changes.noteReferencesResolved += applied.noteReferencesResolved;
    changes.currencyResolved += applied.currencyResolved;
    changes.quartileCorrections += applied.quartileCorrections;
    return record;
  });
  validateFinancialRevision(records, snapshot.evidence, V6, fromSources);
  const summary = { ...summarize(snapshot.parentRecords, records, fromSources), corrections: changes };
  const manifest = { ...snapshot.manifestInputs, outputHash: revisionHash(records), records: records.length, summary };
  return { records, manifest, summary };
}

function manifestPath(emailId: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(emailId)) throw new Error("Invalid email UUID");
  return artifactPath("financial-v6", emailId, "manifest.json");
}

type FinancialV6Manifest = Awaited<ReturnType<typeof prepare>>["manifest"];

async function loadManifest(file: string): Promise<FinancialV6Manifest | null> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function publishManifest(file: string, manifest: FinancialV6Manifest) {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, randomUUID() + ".tmp");
  await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  try {
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || canonical(await loadManifest(file)) !== canonical(manifest)) throw error;
  } finally {
    await unlink(temporary);
  }
  if (canonical(await loadManifest(file)) !== canonical(manifest)) throw new Error("Financial V6 manifest read-back mismatch");
}

export class FinancialV6Service {
  async hasManifest(emailId: string) {
    return (await loadManifest(manifestPath(emailId))) !== null;
  }

  async preview(emailId: string) {
    return prisma.$transaction(async db => {
      const plan = await prepare(db, emailId);
      const stored = await db.financialCell.count({ where: financialScope(emailId, V6) });
      return { summary: plan.summary, outputHash: plan.manifest.outputHash, stored };
    }, snapshotOptions);
  }

  async persist(emailId: string, options: { fromSources?: boolean } = {}) {
    const file = manifestPath(emailId);
    const existing = await loadManifest(file);
    if (existing && options.fromSources) return this.verify(emailId);
    const fromSources = options.fromSources === true || existing?.parentRevision === SOURCE_BASELINE;
    const result = await new FinancialV6Repository().persist(emailId, async db => {
      const plan = await prepare(db, emailId, fromSources);
      if (existing && canonical(existing) !== canonical(plan.manifest)) throw new Error("Financial V6 manifest conflict");
      return plan;
    }, fromSources);
    const { verification } = await this.checkCommitted(emailId, result.manifest, result.records);
    await publishManifest(file, result.manifest);
    return { ...verification, created: result.created, reused: result.reused, manifestPath: file };
  }

  async verify(emailId: string) {
    const file = manifestPath(emailId);
    const manifest = await loadManifest(file);
    if (!manifest) throw new Error("Financial V6 manifest is missing for this email");
    const { verification } = await this.checkCommitted(emailId, manifest);
    return { ...verification, manifestPath: file };
  }

  async selectForDocument(emailId: string, documentId: string, sourceSha256: string) {
    try {
      const manifest = await loadManifest(manifestPath(emailId));
      if (!manifest) throw new Error("Financial V6 reproducibility manifest is missing");
      if (!Array.isArray(manifest.primary) ||
          !manifest.primary.some(document => document.documentId === documentId && document.sourceSha256 === sourceSha256)) {
        throw new Error("Financial V6 manifest does not cover this document and source hash");
      }
      const { committed, documentByUnit } = await this.checkCommitted(emailId, manifest);
      const records = committed.filter(record => documentByUnit.get(record.sourceUnitId) === documentId);
      if (!records.length && manifest.parentRevision !== SOURCE_BASELINE) throw new Error("The document has no verified Financial V6 records");
      return {
        revision: V6, records, manifestHash: sha256(canonical(manifest)), documentFinancialHash: revisionHash(records),
      } as const;
    } catch (error) {
      return { revision: null, reason: error instanceof Error ? error.message : String(error) } as const;
    }
  }

  private checkCommitted(emailId: string, manifest: FinancialV6Manifest, expected?: FinancialV6Record[]) {
    return prisma.$transaction(async db => {
      const fromSources = manifest.parentRevision === SOURCE_BASELINE;
      const snapshot = await readSnapshot(db, emailId, fromSources);
      const { records, outputHash, summary, ...inputs } = manifest;
      if (canonical(inputs) !== canonical(snapshot.manifestInputs)) throw new Error("Financial V6 parent or evidence manifest mismatch");
      const committed = (await db.financialCell.findMany({ where: financialScope(emailId, V6) })).map(financialPayload);
      validateFinancialRevision(committed, snapshot.evidence, V6, fromSources);
      if (expected) verifyImmutableRevision(expected, committed);
      const readBack = summarize(snapshot.parentRecords, committed, fromSources);
      if (committed.length !== records || revisionHash(committed) !== outputHash ||
          canonical({ ...readBack, corrections: summary.corrections }) !== canonical(summary)) {
        throw new Error("Committed Financial V6 records do not match the manifest");
      }
      return {
        verification: { summary, outputHash, parentHash: snapshot.manifestInputs.parentHash, stored: committed.length, parentVerified: true },
        committed,
        documentByUnit: new Map(snapshot.evidence.dataCells.map(unit => [unit.id, unit.batch.documentId])),
      };
    }, snapshotOptions);
  }
}
