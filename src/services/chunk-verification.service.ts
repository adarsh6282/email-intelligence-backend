import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import { doclingConfig } from "../config/docling";
import { artifactPath } from "../config/workspace-profile";
import type { ChunkInput } from "../types/chunking.types";
import type { ValidationReport } from "../types/validation.types";
import { validateChunkIdentity } from "../utils/chunk-integrity";
import { canonical, sha256 } from "../utils/financial-v6-evidence";
import { financialChunkCell, financialRetrievalPolicy } from "../utils/financial-retrieval";
import { embeddingPrefixes, tokenizerStrategy } from "./embedding.service";
import { FinancialV6Service } from "./financial-v6.service";
import type { NumericSourceUnit } from "../utils/numeric-evidence";

export function missingVisualPages(report: ValidationReport) {
  return [...new Set(report.issues.filter(issue => issue.code === "VISUAL_EXTRACTION_MISSING")
    .flatMap(issue => issue.pageNumber === undefined ? [] : [issue.pageNumber]))].sort((a, b) => a - b);
}

export async function verifyChunkCoverage(emailId: string, report: ValidationReport, chunks: ChunkInput[],
  captureSources?: (sources: readonly NumericSourceUnit[]) => void) {
  if (!report.retrievalEligible || !chunks.length) throw new Error("No eligible complete Ollama chunk set");
  const documentId = report.documentId;
  const revision = report.chunkRevision ?? chunkingConfig.revision;
  const recovered = new Map((report.recoveryEvidence ?? []).map(entry => [entry.id, entry]));
  const recoveryBodies = new Map<string, { start: number; end: number; text: string }[]>();
  const selection = await new FinancialV6Service().selectForDocument(emailId, documentId, report.sourceSha256);
  if (!selection.revision || selection.documentFinancialHash !== report.financialRevisionHash) {
    throw new Error("Financial V6 verification changed before chunk read-back");
  }
  const [sources, pages, segments, visuals, continuations] = await Promise.all([
    prisma.sourceUnit.findMany({ where: { batch: { documentId, status: "COMPLETE", normalizationVersion: "normalization-v1" } } }),
    prisma.documentPage.findMany({ where: { documentId }, select: { pageNumber: true, qualityStatus: true } }),
    prisma.emailThreadSegment.findMany({ where: { emailId, revision: "thread-v1" } }),
    prisma.pageVisualExtraction.findMany({
      where: { page: { documentId }, status: "COMPLETE", modelPreset: doclingConfig.chartPreset, revision: doclingConfig.visualRevision },
      select: { id: true, chartCount: true, rawSha256: true, page: { select: { pageNumber: true } } },
    }),
    prisma.tableContinuation.findMany({ where: { documentId, revision: "reconstruction-v1", status: "PENDING_REVIEW" } }),
  ]);
  const sourceMap = new Map(sources.map(source => [source.id, source]));
  const pageMap = new Map(pages.map(page => [page.pageNumber, page.qualityStatus]));
  const segmentMap = new Map(segments.map(segment => [segment.id, segment]));
  const visualMap = new Map(visuals.map(visual => [visual.id, visual]));
  const policy = financialRetrievalPolicy(sourceMap, new Set(pages.filter(page => page.qualityStatus === "CHECKS_PASSED")
    .map(page => page.pageNumber)), continuations);
  const records = new Map(selection.records.map(record => [record.sourceUnitId, record]));
  const sourceIds = new Set<string>(), financialIds = new Set<string>(), visualIds = new Set<string>();
  const chartPictures = new Map<string, Set<number>>();
  const accountedMissing = new Set<number>(), expectedMissing = new Set(missingVisualPages(report));
  const segmentBodies = new Map<string, { start: number; end: number; text: string }[]>();
  const keys = new Set<string>();
  const counts: Record<ChunkInput["type"], number> = { NARRATIVE: 0, TABLE: 0, CHART: 0, PICTURE: 0, EMAIL: 0 };
  let modelDigest = "", model = "", embeddingContextLength = 0;

  for (const [index, chunk] of chunks.entries()) {
    validateChunkIdentity(chunk, documentId, revision);
    if (chunk.ordinal !== index + 1 || keys.has(chunk.chunkKey)) throw new Error("Duplicate key or incomplete ordinal coverage");
    keys.add(chunk.chunkKey);
    counts[chunk.type]++;
    const metadata = JSON.parse(chunk.evidenceJson);
    if (metadata.documentSha256 !== report.sourceSha256 || metadata.financialManifestHash !== selection.manifestHash ||
        metadata.financialRevisionHash !== selection.documentFinancialHash || metadata.financialRevision !== selection.revision ||
        metadata.chunkingAlgorithm !== chunkingConfig.algorithm || metadata.tokenizerStrategy !== tokenizerStrategy ||
        canonical(metadata.embeddingPrefixes) !== canonical(embeddingPrefixes) || metadata.embeddingProvider !== "ollama" ||
        metadata.embeddingDimensions !== chunkingConfig.dimensions || metadata.semanticTask !== "SEMANTIC_SIMILARITY" ||
        !/^[0-9a-f]{64}$/.test(metadata.modelDigest) || typeof metadata.model !== "string" ||
        !Number.isSafeInteger(metadata.embeddingContextLength) || metadata.embeddingContextLength < 1 ||
        canonical(metadata.sourceUnitIds) !== canonical(chunk.sourceUnitIds)) throw new Error("Chunk provenance mismatch");
    if (!index) {
      modelDigest = metadata.modelDigest;
      model = metadata.model;
      embeddingContextLength = metadata.embeddingContextLength;
    }
    if (metadata.modelDigest !== modelDigest || metadata.model !== model || metadata.embeddingContextLength !== embeddingContextLength) {
      throw new Error("Mixed embedding model identities in one chunk revision");
    }
    let needsReview = chunk.pageNumbers.some(page => pageMap.get(page) !== "CHECKS_PASSED");
    if (chunk.pageNumbers.some(page => !pageMap.has(page))) throw new Error("Chunk references an unknown physical page");
    for (const id of chunk.sourceUnitIds) {
      const source = sourceMap.get(id);
      if (!source || source.pageNumbers.some(page => !chunk.pageNumbers.includes(page))) {
        throw new Error("Chunk references an invalid source unit or physical page");
      }
      sourceIds.add(id);
      needsReview ||= source.needsReview;
    }
    for (const entry of metadata.financialCells ?? []) {
      const record = records.get(entry.sourceUnitId);
      if (!record || chunk.type !== "TABLE") throw new Error("Chunk has an invalid Financial V6 reference");
      const flags = policy(record);
      const { context, ...evidence } = entry;
      const expectedContext = record.contextUnitIds.map(id => {
        const source = sourceMap.get(id);
        return { id, label: source?.label ?? null, text: source?.rawText ?? null, pages: source?.pageNumbers ?? [] };
      });
      if (canonical(evidence) !== canonical(financialChunkCell(record, flags).evidence) ||
          canonical(context) !== canonical(expectedContext) || flags.sourceIds.some(id => !chunk.sourceUnitIds.includes(id))) {
        throw new Error("Chunk Financial V6 evidence differs from the primary revision");
      }
      financialIds.add(record.sourceUnitId);
      needsReview ||= flags.needsReview;
    }
    if (chunk.threadSegmentId) {
      const segment = segmentMap.get(chunk.threadSegmentId);
      const start = metadata.bodyStart, end = metadata.bodyEnd;
      if (!segment || chunk.type !== "EMAIL" || metadata.sourceSha256 !== segment.sourceSha256 ||
          metadata.sourceStart !== segment.sourceStart || metadata.sourceEnd !== segment.sourceEnd ||
          metadata.messageType !== segment.type || metadata.sender !== segment.sender ||
          metadata.recipients !== segment.recipients || metadata.subject !== segment.subject ||
          metadata.sentAt !== (segment.sentAt?.toISOString() ?? null) || metadata.ordinal !== segment.ordinal ||
          metadata.authority !== (segment.type === "CURRENT_MESSAGE" ? "current-message" : "historical-content") ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > chunk.content.length) {
        throw new Error("Chunk has an invalid email segment reference");
      }
      const parts = segmentBodies.get(segment.id) ?? [];
      parts.push({ start, end, text: chunk.content.slice(-(end - start)) });
      segmentBodies.set(segment.id, parts);
      needsReview ||= segment.needsReview;
    } else if (chunk.type === "EMAIL") throw new Error("Email chunk lacks its segment");
    if (chunk.visualExtractionId) {
      const visual = visualMap.get(chunk.visualExtractionId);
      if (!visual || chunk.type !== "CHART" || metadata.rawSha256 !== visual.rawSha256 ||
          !Number.isSafeInteger(metadata.pictureIndex) || !chunk.pageNumbers.includes(visual.page.pageNumber)) {
        throw new Error("Chart chunk has an invalid visual extraction reference");
      }
      visualIds.add(visual.id);
      const pictures = chartPictures.get(visual.id) ?? new Set<number>();
      pictures.add(metadata.pictureIndex);
      chartPictures.set(visual.id, pictures);
      needsReview = true;
    } else if (chunk.type === "CHART") throw new Error("Chart chunk lacks its extraction reference");
    if (metadata.recoveryId) {
      const item = recovered.get(metadata.recoveryId);
      const { bodyStart: start, bodyEnd: end } = metadata;
      if (!item || chunk.type !== "NARRATIVE" || !chunk.needsReview || chunk.sourceUnitIds.length ||
          chunk.threadSegmentId || chunk.visualExtractionId || canonical(chunk.pageNumbers) !== canonical([item.page]) ||
          metadata.recoveryRawSha256 !== item.rawSha256 || metadata.strategy !== "review-only-ocr-recovery" ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
          chunk.content !== "Supplementary OCR recovery (requires review)\n" + item.text.slice(start, end)) {
        throw new Error("Invalid supplementary OCR chunk");
      }
      const parts = recoveryBodies.get(item.id) ?? [];
      parts.push({ start, end, text: item.text.slice(start, end) });
      recoveryBodies.set(item.id, parts);
    }
    for (const page of metadata.missingVisualPages ?? []) {
      if (chunk.type !== "PICTURE" || !expectedMissing.has(page) || !chunk.pageNumbers.includes(page)) {
        throw new Error("Invalid missing visual marker");
      }
      accountedMissing.add(page);
      needsReview = true;
    }
    if (needsReview && !chunk.needsReview) throw new Error("Chunk suppressed source review requirements");
  }
  for (const item of recovered.values()) {
    const parts = (recoveryBodies.get(item.id) ?? []).sort((a, b) => a.start - b.start);
    if (parts[0]?.start !== 0 || parts.at(-1)?.end !== item.text.length ||
        parts.some((part, index) => index > 0 && part.start !== parts[index - 1]?.end)) {
      throw new Error("Incomplete supplementary OCR coverage");
    }
  }

  for (const segment of segments) {
    const parts = [...(segmentBodies.get(segment.id) ?? [])].sort((a, b) => a.start - b.start);
    const text = segment.rawText.trim() ? segment.rawText : "[Empty email segment]";
    if (!parts.length || parts[0]!.start !== 0 || parts.at(-1)!.end !== text.length ||
        parts.some((part, index) => index > 0 && part.start !== parts[index - 1]!.end) ||
        parts.map(part => part.text).join("") !== text) throw new Error("Incomplete email segment body coverage");
  }
  if (sources.some(source => !sourceIds.has(source.id)) || selection.records.some(record => !financialIds.has(record.sourceUnitId)) ||
      [...expectedMissing].some(page => !accountedMissing.has(page)) ||
      visuals.some(visual => (chartPictures.get(visual.id)?.size ?? 0) !== visual.chartCount)) {
    throw new Error("Incomplete coverage of source units, financial records or visual evidence");
  }
  captureSources?.(sources);
  return {
    documentId, sourceSha256: report.sourceSha256, financialRevision: selection.revision,
    financialManifestHash: selection.manifestHash, financialRevisionHash: selection.documentFinancialHash,
    revision, algorithm: chunkingConfig.algorithm,
    embedding: { provider: chunkingConfig.provider, model, digest: modelDigest, dimensions: chunkingConfig.dimensions,
      contextLength: embeddingContextLength, prefixes: embeddingPrefixes },
    tokenizerStrategy, targetTokenBudget: chunkingConfig.maxTokens, similarityThreshold: chunkingConfig.similarityThreshold,
    outputHash: sha256(canonical(chunks)),
    coverage: { chunks: chunks.length, reviewChunks: chunks.filter(chunk => chunk.needsReview).length, counts,
      sourceUnits: sourceIds.size, financialRecords: financialIds.size, emailSegments: segmentBodies.size,
      chartExtractions: visualIds.size, missingVisualPages: [...accountedMissing].sort((a, b) => a - b) },
  };
}

type ChunkManifest = Awaited<ReturnType<typeof verifyChunkCoverage>>;

export async function verifyChunkManifest(emailId: string, manifest: ChunkManifest, options: { publish?: boolean; ollamaVersion?: string } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(emailId)) throw new Error("Invalid chunk manifest email identifier");
  const directory = artifactPath("chunks", manifest.revision, emailId);
  const filename = path.join(directory, "manifest.json");
  if (options.publish) {
    await mkdir(directory, { recursive: true });
    const temporary = path.join(directory, randomUUID() + ".tmp");
    await writeFile(temporary, JSON.stringify({ ollamaVersion: options.ollamaVersion, ...manifest }, null, 2) + "\n", { flag: "wx" });
    try {
      await link(temporary, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await unlink(temporary);
    }
  }
  const { ollamaVersion, ...stored } = JSON.parse(await readFile(filename, "utf8"));
  if (typeof ollamaVersion !== "string" || canonical(stored) !== canonical(manifest)) {
    throw new Error("Committed chunks differ from the immutable reproducibility manifest");
  }
  return { filename, ollamaVersion };
}
