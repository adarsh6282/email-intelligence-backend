import { prisma } from "../config/database";
import { chunkingConfig, isSupplementalChunkRevision } from "../config/chunking";
import { sha256 } from "../utils/financial-v6-evidence";
import { pdfRenderConfig } from "../config/pdf-render";

export function committedChunkRevision(report: { reportJson: string; reportSha256: string } | null, documentId: string, sourceSha256: string) {
  if (!report) return chunkingConfig.revision;
  const body = JSON.parse(report.reportJson);
  if (sha256(report.reportJson) !== report.reportSha256 || body.documentId !== documentId || body.sourceSha256 !== sourceSha256) {
    throw new Error("Committed validation report differs from document scope");
  }
  const revision = body.chunkRevision;
  if (revision === undefined) return chunkingConfig.revision;
  if (typeof revision !== "string" || !isSupplementalChunkRevision(revision)) throw new Error("Invalid committed chunk revision");
  return revision;
}

export function normalizedRecoveryText(raw: string, primaryTextLength: number) {
  const result = JSON.parse(raw);
  const document = result.document?.json_content;
  if (result.status !== "success" || !document || !Array.isArray(document.texts) ||
      Object.keys(document.pages ?? {}).join() !== "1") return null;
  const lines = new Set<string>();
  for (const unit of document.texts) {
    if (typeof unit?.text !== "string" || !Array.isArray(unit.prov) || !unit.prov.length ||
        unit.prov.some((ref: { page_no?: number }) => ref?.page_no !== 1)) continue;
    const text = unit.text.replace(/\s+/g, " ").trim();
    if (/[\p{L}\p{N}]/u.test(text)) lines.add(text);
  }
  const text = [...lines].join("\n").slice(0, 4000).trim();
  const characters = Array.from(text.matchAll(/[\p{L}\p{N}]/gu)).length;
  return characters >= 30 && text.length > primaryTextLength ? text : null;
}

export async function inspectRecoveries(documentId: string, sourceSha256: string) {
  const attempts = await prisma.pageRecovery.findMany({
    where: { page: { documentId }, metadata: { path: ["version"], equals: "recovery-v1" }, rotation: 0 },
    orderBy: [{ pageId: "asc" }, { id: "asc" }],
    select: { id: true, metadata: true, imageBytes: true, imageSha256: true, rawJson: true, rawSha256: true, status: true,
      page: { select: { pageNumber: true, qualityReport: true, extractionBatch: { select: { rawSha256: true } } } } },
  });
  const accepted = new Map<number, { id: string; page: number; rawSha256: string; text: string }>();
  const rejected: { id: string; page: number }[] = [];
  for (const attempt of attempts) {
    const page = attempt.page.pageNumber;
    const meta = attempt.metadata as { sourceSha256?: string; primaryExtractionHash?: string; physicalPageNumber?: number;
      temporaryPageNumber?: number; width?: number; height?: number; originalImageHash?: string };
    const quality = attempt.page.qualityReport as { textLength?: number; reasons?: string[] } | null;
    let text = null;
    if (attempt.status === "COMPLETE" && attempt.rawJson && attempt.rawSha256 && sha256(attempt.rawJson) === attempt.rawSha256 &&
        sha256(attempt.imageBytes) === attempt.imageSha256 && meta?.sourceSha256 === sourceSha256 &&
        attempt.page.extractionBatch?.rawSha256 && meta.primaryExtractionHash === attempt.page.extractionBatch.rawSha256 &&
        meta.physicalPageNumber === page && meta.temporaryPageNumber === 1 &&
        typeof meta.originalImageHash === "string" && /^[a-f0-9]{64}$/.test(meta.originalImageHash) &&
        Number.isSafeInteger(meta.width) && Number.isSafeInteger(meta.height) &&
        meta.width! > 0 && meta.height! > 0 && meta.width! * meta.height! <= pdfRenderConfig.maxPixels &&
        eligibleRecovery(quality?.reasons)) {
      try { text = normalizedRecoveryText(attempt.rawJson, quality?.textLength ?? 0); } catch { /* rejected below */ }
    }
    if (text && attempt.rawSha256 && !accepted.has(page)) accepted.set(page, { id: attempt.id, page, rawSha256: attempt.rawSha256, text });
    else rejected.push({ id: attempt.id, page });
  }
  return { accepted: [...accepted.values()].sort((a, b) => a.page - b.page), rejected };
}

export function eligibleRecovery(reasons?: string[]) {
  return reasons?.some(reason => ["NO_EXTRACTED_CONTENT", "LOW_TEXT_CONTENT", "ROTATED_PAGE_REVIEW"].includes(reason)) ?? false;
}
