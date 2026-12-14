import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { artifactPath } from "../config/workspace-profile";
import { prisma } from "../config/database";
import { pdfRenderConfig } from "../config/pdf-render";
import { FINANCIAL_BASELINE_REVISION } from "../config/financial";
import { recoveryHash } from "../repositories/targeted-table-recovery.repository";
import type { DoclingResponse } from "../types/docling.types";
import { compareTableRecovery, doclingPdfBox, overlap, tablesForPage, type RecoveryTable } from "../utils/table-recovery-comparison";
import { TargetedTableRecoveryService, type RecoveryStrategy } from "./targeted-table-recovery.service";
import { reconcileTable } from "../utils/table-reconciliation";

const round = "table-reconciliation-v1";
type Geometry = Parameters<typeof tablesForPage>[2];
type Comparison = ReturnType<typeof compareTableRecovery>;

interface AttemptMetadata extends Geometry {
  strategy: string;
  dpi: number;
  originalWidth: number;
  originalHeight: number;
  originalImageSha256: string;
  originalPath: string;
  physicalPageNumber: number;
  sourceSha256: string;
  primaryExtractionHash: string;
  documentId: string;
  processingMs?: number;
  reconciliationRound?: string;
  targetTableId?: string;
}

function readMetadata(value: unknown): AttemptMetadata | null {
  if (!value || typeof value !== "object") return null;
  const m = value as AttemptMetadata;
  return typeof m.strategy === "string" && typeof m.originalPath === "string" &&
    /^[a-f0-9]{64}$/.test(m.originalImageSha256) && [m.width, m.height, m.originalWidth, m.originalHeight].every(n =>
      Number.isSafeInteger(n) && n > 0) && [0, 90, 180, 270].includes(m.rotation) &&
    !!m.crop && [m.crop.left, m.crop.top, m.crop.width, m.crop.height].every(Number.isSafeInteger) &&
    m.crop.left >= 0 && m.crop.top >= 0 && m.crop.width > 0 && m.crop.height > 0 &&
    Array.isArray(m.viewportTransform) && m.viewportTransform.length === 6 && m.viewportTransform.every(Number.isFinite)
    ? m : null;
}

function cropTables(tables: RecoveryTable[], metadata: AttemptMetadata) {
  if (!["crop", "expanded-crop"].includes(metadata.strategy)) return tables;
  if (metadata.targetTableId) return tables.filter(table => table.id === metadata.targetTableId);
  const { width, height } = metadata;
  const crop = doclingPdfBox({ l: 0, t: 0, r: width, b: height, coord_origin: "TOPLEFT" }, { width, height }, metadata);
  return crop ? tables.filter(table => table.box &&
    overlap(table.box, crop) / ((table.box.right - table.box.left) * (table.box.bottom - table.box.top)) >= 0.98) : [];
}

export function selectAlternativeStrategies(prior: Comparison, highResolutionFits: boolean): RecoveryStrategy[] {
  if (!prior.recoveredTables || !prior.tables.length) return ["original", "contrast"];
  if (prior.tables.some(table => table.before.overlaps > table.after.overlaps &&
      table.after.filledCells < table.before.filledCells)) return ["original", "expanded-crop"];
  if (highResolutionFits && prior.tables.some(table => table.lost.numericValues.length >= 3)) {
    return ["original", "high-resolution"];
  }
  return ["original", "contrast"];
}

async function pageRecords(emailId: string, pageNumbers: number[]) {
  return prisma.documentPage.findMany({
    where: { pageNumber: { in: pageNumbers }, document: { attachment: { emailId } } },
    include: { document: { select: { sourceSha256: true } }, extractionBatch: true,
      recoveryAttempts: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    orderBy: [{ pageNumber: "asc" }, { documentId: "asc" }],
  });
}

type PageRecord = Awaited<ReturnType<typeof pageRecords>>[number];

function verifiedPage(page: PageRecord) {
  const batch = page.extractionBatch;
  if (page.extractionStatus !== "EXTRACTED" || batch?.status !== "COMPLETE" || batch.documentId !== page.documentId ||
      !batch.rawJson || recoveryHash(batch.rawJson) !== batch.rawSha256) throw new Error("Primary batch integrity failed");
  const primary = JSON.parse(batch.rawJson) as DoclingResponse;
  if (primary.status !== "success" || !primary.document?.json_content?.pages[String(page.pageNumber)]) {
    throw new Error("Primary response lacks the selected physical page");
  }
  const evidence = page.recoveryAttempts.map(record => {
    const metadata = readMetadata(record.metadata);
    return { record, metadata: metadata && metadata.sourceSha256 === page.document.sourceSha256 &&
      metadata.primaryExtractionHash === batch.rawSha256 && metadata.documentId === page.documentId &&
      metadata.physicalPageNumber === page.pageNumber ? metadata : null };
  });
  const anchor = evidence.find(({ record, metadata }) => record.status === "COMPLETE" &&
    metadata?.strategy === "crop" && metadata.dpi === 300) ?? evidence.find(({ metadata }) => metadata?.dpi === 300);
  if (!anchor?.metadata) throw new Error("No original 300 DPI page geometry is available from the recovery attempts");
  const original = anchor.metadata;
  const geometry: Geometry = { width: original.originalWidth, height: original.originalHeight, rotation: 0,
    crop: { left: 0, top: 0, width: original.originalWidth, height: original.originalHeight },
    viewportTransform: original.viewportTransform };
  const tables = tablesForPage(primary.document.json_content, page.pageNumber, geometry);
  const alternatives = evidence.map(({ record, metadata }) => {
    const base = { id: record.id, variantKey: record.variantKey, strategy: metadata?.strategy ?? "unknown",
      durationMs: metadata?.processingMs ?? null, round: metadata?.reconciliationRound ?? null,
      imageSha256: record.imageSha256, rawSha256: record.rawSha256, metadata };
    const unavailable = (issue: string) => ({ ...base, issue, status: record.status, tables: [] as RecoveryTable[],
      scopedPrimary: [] as RecoveryTable[], image: null as Uint8Array | null });
    if (!metadata) return unavailable("Recovery provenance does not match the primary page.");
    if (record.status !== "COMPLETE") return unavailable(record.error ?? "Recovery status is " + record.status);
    if (!record.rawJson || recoveryHash(record.rawJson) !== record.rawSha256 ||
        recoveryHash(record.imageBytes) !== record.imageSha256) return unavailable("Recovery hash verification failed.");
    try {
      const result = JSON.parse(record.rawJson) as DoclingResponse;
      if (result.status !== "success" || !result.document.json_content.pages["1"]) {
        return unavailable("Recovery response does not cover its temporary page.");
      }
    return { ...base, issue: null, status: record.status, tables: tablesForPage(result.document.json_content, 1, metadata),
        scopedPrimary: cropTables(tables, metadata), image: record.imageBytes };
    } catch (error) {
      return unavailable("Recovery response could not be parsed: " + (error instanceof Error ? error.message : String(error)));
    }
  });
  return { original, geometry, tables, alternatives, batchId: batch.id, primaryHash: batch.rawSha256 };
}

export class TableReconciliationService {
  async readPages(emailId: string, pages: number[]) {
    const records = await pageRecords(emailId, pages);
    return pages.map(pageNumber => {
      const matches = records.filter(record => record.pageNumber === pageNumber);
      if (matches.length !== 1) throw new Error("Expected exactly one document for physical page " + pageNumber);
      return { pageNumber, documentId: matches[0]!.documentId, ...verifiedPage(matches[0]!) };
    });
  }

  async reconcile(emailId: string, pages: number[]) {
    const states = await this.readPages(emailId, pages);
    const directory = artifactPath("table-reconciliation", emailId + "-" + pages.join("-"));
    const images = path.join(directory, "images");
    await mkdir(images, { recursive: true });
    const uncertainty = await prisma.sourceUnit.findMany({
      where: { type: "TABLE_CELL", batchId: { in: states.map(state => state.batchId) },
        pageNumbers: { hasSome: pages }, batch: { document: { attachment: { emailId } } } },
      select: { id: true, batchId: true, pageNumbers: true, parentSourceKey: true, rawText: true,
        rowStart: true, columnStart: true, needsReview: true, reviewReasons: true,
        financialCells: { where: { revision: FINANCIAL_BASELINE_REVISION },
          select: { status: true, reviewReasons: true } } },
      orderBy: [{ rowStart: "asc" }, { columnStart: "asc" }, { id: "asc" }],
    });
    const results = [];
    for (const page of states) {
      let originalImage: string | null = null;
      let imageIssue: string | null = null;
      try {
        const filename = page.original.originalImageSha256 + ".png";
        const original = await readFile(artifactPath("targeted-table-recovery", filename));
        if (recoveryHash(original) !== page.original.originalImageSha256) throw new Error("Original image hash mismatch");
        originalImage = await storeImage(images, filename, original);
      } catch (error) {
        imageIssue = error instanceof Error ? error.message : String(error);
      }

      const alternatives = [];
      for (const { image, ...attempt } of page.alternatives) {
        alternatives.push({ ...attempt, image: image ? await storeImage(images, attempt.imageSha256 + ".png", image) : null });
      }
      // Prior isolated crops define the pilot scope. Full-page alternatives can contain other tables.
      const cropTargets = new Set(page.alternatives.filter(attempt => attempt.strategy === "crop")
        .flatMap(attempt => attempt.scopedPrimary.map(table => table.id)));
      const scope = cropTargets.size ? page.tables.filter(table => cropTargets.has(table.id)) : page.tables;
      const tables = scope.map(primary => {
        const primaryUncertainty = uncertainty.filter(cell => cell.batchId === page.batchId &&
          cell.parentSourceKey === primary.id && cell.pageNumbers.includes(page.pageNumber) &&
          (cell.needsReview || cell.reviewReasons.length ||
            cell.financialCells.some(record => record.status !== "CANDIDATE" || record.reviewReasons.length)));
        const comparison = reconcileTable(primary, page.alternatives.map(attempt => ({
          attemptId: attempt.id, strategy: attempt.strategy, issue: attempt.issue,
          tables: attempt.tables, scopedPrimary: attempt.scopedPrimary,
        })), !!originalImage);
        return { primary, primaryUncertainty, ...comparison };
      });
      results.push({ pageNumber: page.pageNumber, documentId: page.documentId, primaryHash: page.primaryHash,
        originalImage, imageIssue, tables, alternatives,
        unrelatedPrimaryTables: page.tables.filter(table => !scope.includes(table)).map(table => table.id) });
    }
    const decisions = results.flatMap(page => page.tables);
    return {
      directory, emailId, activeFinancialRevision: FINANCIAL_BASELINE_REVISION,
      verifiedCalculationInputs: [],
      summary: {
        totalAlternatives: results.reduce((sum, page) => sum + page.alternatives.length, 0),
        primaryRetained: decisions.filter(table => table.primaryRetained).length,
        fullCandidates: decisions.filter(table => table.decision === "RECOVERY_CANDIDATE").length,
        partialCandidates: decisions.filter(table => table.decision === "PARTIAL_RECOVERY_CANDIDATE").length,
        unresolvedTables: decisions.filter(table => table.decision === "UNRESOLVED").length,
        manualReviewRequired: decisions.filter(table => table.decision === "MANUAL_REVIEW_REQUIRED").length,
      },
      pages: results,
    };
  }

  async runAlternatives(emailId: string, pages: number[], source: string | undefined,
    onEvent: (event: unknown) => void,
  ) {
    const states = await this.readPages(emailId, pages);
    let failures = 0;
    for (const page of states) {
      const crop = page.alternatives.find(attempt => attempt.strategy === "crop" && !attempt.issue);
      if (!crop) {
        onEvent({ page: page.pageNumber, skipped: "No previous isolated crop is available to guide strategy choice." });
        continue;
      }
      const prior = compareTableRecovery(crop.scopedPrimary, crop.tables);
      const highResolutionFits = Math.ceil(page.original.originalWidth * 4 / 3) *
        Math.ceil(page.original.originalHeight * 4 / 3) <= pdfRenderConfig.maxPixels;
      const strategies = selectAlternativeStrategies(prior, highResolutionFits);
      const recorded = page.alternatives.filter(attempt => attempt.round === round);
      let remaining = Math.max(0, 2 - recorded.length);
      for (const strategy of strategies) {
        if (page.alternatives.some(attempt => attempt.strategy === strategy)) {
          onEvent({ page: page.pageNumber, strategy, skipped: "A stored attempt already uses this strategy." });
          continue;
        }
        if (!remaining) break;
        remaining--;
        onEvent({ page: page.pageNumber, strategy, basedOn: prior.decision, highResolutionFits });
        failures += await new TargetedTableRecoveryService().run(emailId,
          { pages: [page.pageNumber], limit: 1, strategy, source, reconciliationRound: round }, () => {},
          event => {
            const result = event as { processingMs?: number; error?: string; recoveryId?: string };
            onEvent({ page: page.pageNumber, strategy, processingMs: result.processingMs, error: result.error,
              recoveryId: result.recoveryId });
          });
      }
    }
    return failures;
  }
}

async function storeImage(directory: string, filename: string, bytes: Uint8Array) {
  const destination = path.join(directory, filename);
  try {
    await writeFile(destination, bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (recoveryHash(await readFile(destination)) !== recoveryHash(bytes)) throw new Error("Review image readback mismatch");
  }
  return "images/" + filename;
}

export type TableReconciliationReport = Awaited<ReturnType<TableReconciliationService["reconcile"]>>;
