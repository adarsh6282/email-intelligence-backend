import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { artifactPath } from "../config/workspace-profile";
import { prisma } from "../config/database";
import { doclingConfig } from "../config/docling";
import { ExtractionRepository } from "../repositories/extraction.repository";
import { TargetedTableRecoveryRepository, recoveryHash } from "../repositories/targeted-table-recovery.repository";
import type { DoclingResponse } from "../types/docling.types";
import type { PreprocessingOptions } from "../types/image-preprocessing.types";
import type { RenderedPage } from "../types/page-render.types";
import { imageToPdf } from "../utils/image-to-pdf";
import { compareTableRecovery, doclingImageBox, overlap, tablesForPage, type Box } from "../utils/table-recovery-comparison";
import { DoclingService } from "./docling.service";
import { ImagePreprocessingService } from "./image-preprocessing.service";
import { NormalizationService } from "./normalization.service";
import { PageRenderService } from "./page-render.service";
import { PdfSourceService } from "./pdf-source.service";
import { TableAnomalyService } from "./table-anomaly.service";

export const recoveryStrategies = ["auto", "original", "high-resolution", "crop", "expanded-crop", "grayscale", "contrast", "denoise", "rotation"] as const;
export type RecoveryStrategy = typeof recoveryStrategies[number];

interface Candidate {
  pageNumber: number;
  severityScore: number;
  anomalousCells: number;
  recoveryFindings: number;
  categories: Partial<Record<string, number>>;
  ambiguousGeometry: number;
}

export function prioritizeTableRecovery(candidates: Candidate[]) {
  const score = (page: Candidate) => page.severityScore + page.anomalousCells + page.recoveryFindings +
    4 * (page.categories.MERGED_CELL_BOUNDARY ?? 0) + 2 * (page.categories.COMBINED_VALUES ?? 0) +
    (page.categories.MIXED_MONETARY_PERCENTAGE ?? 0) + (page.categories.OCR_DASH_SUBSTITUTION ?? 0) +
    2 * page.ambiguousGeometry;
  return candidates.filter(page => page.recoveryFindings > 0)
    .sort((a, b) => score(b) - score(a) || a.pageNumber - b.pageNumber);
}

function imageGeometry(page: RenderedPage) {
  return { width: page.width, height: page.height, rotation: 0 as const, viewportTransform: page.viewportTransform,
    crop: { left: 0, top: 0, width: page.width, height: page.height } };
}

async function preserveOriginal(image: RenderedPage) {
  const directory = artifactPath("targeted-table-recovery");
  const imagePath = path.join(directory, image.sha256 + ".png");
  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, randomUUID() + ".tmp");
  await writeFile(temporary, image.bytes, { flag: "wx" });
  try {
    await link(temporary, imagePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  if (recoveryHash(await readFile(imagePath)) !== image.sha256) throw new Error("Original page image readback failed");
  return imagePath;
}

function cropForTable(tableId: string | null, tables: { id: string; box: Box | null }[], image: RenderedPage, expanded = false, headingBoxes: Box[] = []) {
  const target = tables.find(table => table.id === tableId);
  if (!target?.box || tables.some(table => !table.box)) return null;
  const padding = Math.ceil(image.dpi * (expanded ? 0.35 : 0.1));
  const { box } = target;
  const headings = expanded ? headingBoxes.filter(heading => heading.bottom <= box.top + image.dpi / 20 &&
    box.top - heading.bottom <= image.dpi / 2 && heading.left < box.right && box.left < heading.right) : [];
  const left = Math.max(0, Math.floor(Math.min(box.left, ...headings.map(heading => heading.left))) - padding);
  const top = Math.max(0, Math.floor(Math.min(box.top, ...headings.map(heading => heading.top))) - padding);
  const right = Math.min(image.width, Math.ceil(Math.max(box.right, ...headings.map(heading => heading.right))) + padding);
  const bottom = Math.min(image.height, Math.ceil(box.bottom) + padding);
  if (tables.some(table => table.id !== tableId && table.box && overlap(table.box, { left, top, right, bottom }) > 0)) return null;
  return { left, top, width: right - left, height: bottom - top };
}

export class TargetedTableRecoveryService {
  constructor(
    private readonly pdfSource = new PdfSourceService(),
    private readonly renderer = new PageRenderService(),
    private readonly preprocessing = new ImagePreprocessingService(),
    private readonly docling = new DoclingService(),
    private readonly attempts = new TargetedTableRecoveryRepository(),
  ) {}

  async run(emailId: string, options: { pages?: number[]; limit: number; strategy: RecoveryStrategy; source?: string; reconciliationRound?: string },
    onSelection: (selection: unknown) => void,
    onResult: (result: unknown) => void,
  ) {
    const report = await new TableAnomalyService().inspect(emailId);
    const candidates = report.affectedPages.map(page => ({
      ...page,
      ambiguousGeometry: report.cells.filter(cell => cell.documentId === page.documentId &&
        cell.pageNumbers.includes(page.pageNumber) &&
        cell.reviewReasons.some(reason => /bounding box|page location|geometry/i.test(reason))).length,
    }));
    const ranked = prioritizeTableRecovery(candidates);
    const selected = (options.pages ?? ranked.map(page => page.pageNumber)).slice(0, options.limit);
    onSelection(selected.map(pageNumber => ({
      pageNumber,
      selection: options.pages ? "Explicitly requested" : "Ranked anomaly recovery candidate",
      evidence: candidates.filter(candidate => candidate.pageNumber === pageNumber),
    })));
    if (!selected.length) return 0;
    const pdf = await this.pdfSource.getPdf(emailId, options.source);
    await this.docling.checkHealth();
    let failures = 0;

    for (const pageNumber of selected) {
      const started = performance.now();
      let attemptedStrategy = options.strategy;
      try {
        const page = await prisma.documentPage.findFirstOrThrow({
          where: { pageNumber, document: { attachmentId: pdf.attachmentId, sourceSha256: pdf.sha256 } },
          include: { extractionBatch: true },
        });
        const batch = page.extractionBatch;
        if (!batch?.rawJson || !batch.rawSha256 || page.extractionStatus !== "EXTRACTED" || batch.documentId !== page.documentId) {
          throw new Error("Primary extraction is unavailable");
        }
        await new ExtractionRepository().verifyBatch(batch.id, batch.rawSha256);
        if (recoveryHash(batch.rawJson) !== batch.rawSha256) throw new Error("Primary extraction hash mismatch");
        const primary = (JSON.parse(batch.rawJson) as DoclingResponse).document.json_content;
        const original = await this.renderer.renderPage(pdf.bytes, pageNumber, 300);
        const originalPath = await preserveOriginal(original);
        const size = (primary.pages[String(pageNumber)] as { size?: unknown } | undefined)?.size;
        const sourceTables = primary.tables.filter(table => table.prov.some(provenance => provenance.page_no === pageNumber));
        const tableBoxes = sourceTables.map(table => ({
          id: table.self_ref,
          box: table.prov.length === 1 ? doclingImageBox(table.prov[0]?.bbox, size, original) : null,
        }));
        const targetIds = [...new Set(report.cells.filter(cell => cell.documentId === page.documentId &&
          cell.pageNumbers.length === 1 && cell.pageNumbers[0] === pageNumber &&
          cell.findings.some(finding => finding.recommendRecovery)).map(cell => cell.tableSourceKey))];
        const targetId = targetIds.length === 1 ? targetIds[0]! :
          (options.strategy === "crop" || options.strategy === "expanded-crop") && sourceTables.length === 1 ? sourceTables[0]!.self_ref : null;
        const expanded = options.strategy === "expanded-crop";
        const headingBoxes = expanded ? primary.texts
          .filter(text => /heading|section_header|title|caption/i.test(text.label) ||
            /^(?:in\s+)?(?:[£€$]|GBP|USD|EUR)/i.test(text.text.trim()))
          .flatMap(text => text.prov.filter(provenance => provenance.page_no === pageNumber)
            .map(provenance => doclingImageBox(provenance.bbox, size, original)))
          .filter((box): box is Box => box !== null) : [];
        const crop = cropForTable(targetId, tableBoxes, original, expanded, headingBoxes);
        const strategy: Exclude<RecoveryStrategy, "auto"> = options.strategy === "auto"
          ? crop && crop.width * crop.height < 0.8 * original.width * original.height ? "crop" : "original"
          : options.strategy;
        attemptedStrategy = strategy;
        const cropped = strategy === "crop" || strategy === "expanded-crop";
        if (cropped && !crop) throw new Error("No isolated, reliably bounded table region is available for cropping");
        if (strategy === "rotation" && (!page.rotation || page.rotation !== original.originalRotation)) {
          throw new Error("No corroborated nonzero rotation is available in the page and PDF metadata");
        }
        let render = original;
        if (strategy === "high-resolution") render = await this.renderer.renderPage(pdf.bytes, pageNumber, 400);
        const preprocess: PreprocessingOptions = {
          crop: cropped ? crop! : undefined,
          grayscale: strategy === "grayscale",
          enhanceContrast: strategy === "contrast",
          reduceNoise: strategy === "denoise",
        };
        const image = await this.preprocessing.preprocess(render, preprocess);
        const primaryTables = tablesForPage(primary, pageNumber, imageGeometry(original))
          .filter(table => !cropped || table.id === targetId);
        const metadata = {
          revision: "targeted-table-recovery-v1", documentId: page.documentId, physicalPageNumber: pageNumber,
          sourceSha256: pdf.sha256, primaryExtractionHash: batch.rawSha256, strategy, originalPath,
          originalImageSha256: original.sha256, renderedImageSha256: render.sha256, dpi: render.dpi,
          originalRotation: original.originalRotation, rotation: image.rotation, crop: { ...image.crop },
          viewportTransform: image.viewportTransform, operations: image.operations, width: image.width, height: image.height,
          originalWidth: original.width, originalHeight: original.height, quality: image.quality,
          temporaryPageNumber: 1, converter: { ocrPreset: doclingConfig.ocrPreset, tablePreset: doclingConfig.tablePreset,
            tableMode: "accurate", forceOcr: true, ocrLanguage: "en", timeoutMs: doclingConfig.timeout },
          ...(options.reconciliationRound ? { reconciliationRound: options.reconciliationRound } : {}),
          ...(cropped && expanded ? { targetTableId: targetId } : {}),
        };
        const attempt = await this.attempts.run({
          pageId: page.id, imageBytes: image.bytes, rotation: image.rotation, metadata,
        }, async () => {
          const identical = options.reconciliationRound
            ? await this.attempts.findIdenticalResponse(page.id, image.bytes, render.dpi, metadata.converter) : undefined;
          const extracted = identical?.rawJson || JSON.stringify(await this.docling.extractPdf(
            await imageToPdf(image.bytes, render.dpi), "table-recovery-page-" + pageNumber + ".pdf", 1, 1,
          ));
          const recovered = JSON.parse(extracted) as DoclingResponse;
          const geometry = tablesForPage(recovered.document.json_content, 1, image).map(table => ({
            id: table.id, box: table.box && { ...table.box },
            cells: table.cells.map(cell => ({ row: cell.row, column: cell.column, box: cell.box && { ...cell.box } })),
          }));
          return { rawJson: extracted, geometry, reusedResponseFrom: identical?.id };
        });
        const recovered = JSON.parse(attempt.rawJson) as DoclingResponse;
        // Reuse the existing normalizer as a structural check only. Its records remain in memory.
        new NormalizationService().normalizeBatch(attempt.id, attempt.rawJson, 1, 1);
        const comparison = compareTableRecovery(primaryTables, tablesForPage(recovered.document.json_content, 1, image));
        const recorded = attempt.metadata as { processingMs?: number } | null;
        onResult({ pageNumber, strategy, recoveryId: attempt.id, reused: attempt.reused,
          sourceImage: originalPath, rawSha256: attempt.rawSha256, processingMs: Math.round(performance.now() - started),
          originalAttemptMs: recorded?.processingMs,
          doclingSeconds: recovered.processing_time, comparison });
      } catch (error) {
        failures++;
        onResult({ pageNumber, strategy: attemptedStrategy, decision: "FAILED",
          processingMs: Math.round(performance.now() - started), error: error instanceof Error ? error.message : String(error) });
      }
    }
    return failures;
  }
}
