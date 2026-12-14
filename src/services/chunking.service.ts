import { createHash } from "node:crypto";

import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import { doclingConfig } from "../config/docling";

import { EmbeddingService, embeddingPrefixes, tokenizerStrategy } from "./embedding.service";
import { chunkKey, startsNewNarrative } from "../utils/chunk-integrity";
import { isDataCell } from "../utils/financial-v6-evidence";
import { FinancialV6Service } from "./financial-v6.service";
import { financialChunkCell, financialRetrievalPolicy } from "../utils/financial-retrieval";

import type {
  ChunkInput,
  ChunkType,
  ChunkEvidence,
} from "../types/chunking.types";
import type { ValidationReport } from "../types/validation.types";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

type FinancialContext = ReturnType<typeof financialChunkCell>["evidence"] & {
  context: { id: string; label: string | null; text: string | null; pages: number[] }[];
};

export class ChunkingService {

  constructor(
    private readonly embeddingService: EmbeddingService
  ) {}

  // Split oversized content without dropping text.

  private async splitText(
    text: string,
    prefix = ""
  ): Promise<string[]> {

    const count =
      await this.embeddingService.countTokens(
        prefix + text
      );

    if (count <= chunkingConfig.maxTokens && Buffer.byteLength(text, "utf8") <= 2000) {
      return [text];
    }

    const characters = Array.from(text);

    if (characters.length <= 1) {
      throw new Error("Chunk context exceeds token limit");
    }

    let midpoint = Math.floor(
      characters.length / 2
    );

    // Prefer splitting at a whitespace boundary.

    for (
      let i = midpoint;
      i > midpoint / 2;
      i--
    ) {
      if (/\s/.test(characters[i]!)) {
        midpoint = i;
        break;
      }
    }

    const left = characters
      .slice(0, midpoint)
      .join("");

    const right = characters
      .slice(midpoint)
      .join("");

    const first = await this.splitText(
      left,
      prefix
    );

    const second = await this.splitText(
      right,
      prefix
    );

    return [...first, ...second];
  }

  async createChunks(
    emailId: string,
    options: { maxPages?: number; missingVisualPages?: number[]; signal?: AbortSignal;
      report?: ValidationReport; primaryChunks?: ChunkInput[] } = {},
  ): Promise<ChunkInput[]> {

    // 1. Retrieve the document.

    const documents = await prisma.document.findMany({
      where: {
        attachment: {
          emailId,
        },
      },
    });

    if (documents.length !== 1) {
      throw new Error("Expected one PDF document");
    }

    const document = documents[0]!;
    const selection = await new FinancialV6Service().selectForDocument(emailId, document.id, document.sourceSha256);
    if (!selection.revision) throw new Error("Chunking requires verified Financial V6: " + selection.reason);
    const identity = await this.embeddingService.identity(options.signal);

    const chunks: ChunkInput[] = [];
    const revision = options.report?.chunkRevision ?? chunkingConfig.revision;
    for (const { chunkKey: _key, ...primary } of options.primaryChunks ?? []) {
      if (primary.type === "CHART" || primary.type === "PICTURE") continue;
      const evidence = JSON.parse(primary.evidenceJson);
      if (primary.documentId !== document.id || evidence.model !== identity.model ||
          evidence.modelDigest !== identity.digest || evidence.embeddingContextLength !== identity.contextLength || evidence.recoveryId) {
        throw new Error("Primary chunk seed does not match the document and installed embedding model");
      }
      const record = { ...primary, ordinal: chunks.length + 1, revision };
      chunks.push({ ...record, chunkKey: chunkKey(record) });
    }

    // 2. Retrieve normalized source units.

    const units = await prisma.sourceUnit.findMany({
      where: {
        batch: {
          documentId: document.id,
          status: "COMPLETE",
          normalizationVersion: "normalization-v1",
        },
      },

      orderBy: [
        { batchId: "asc" },
        { readingOrder: "asc" },
        { sourceKey: "asc" },
      ],
    });

    type Unit = (typeof units)[number];

    const unitMap = new Map(
      units.map((unit) => [unit.id, unit])
    );

    const pages = await prisma.documentPage.findMany({
      where: {
        documentId: document.id,
      },
    });

    const pageMap = new Map(
      pages.map((page) => [
        page.pageNumber,
        page,
      ])
    );

    const financialMap = new Map(
      selection.records.map((cell) => [
        cell.sourceUnitId,
        cell,
      ])
    );
    const continuations = await prisma.tableContinuation.findMany({
      where: { documentId: document.id, revision: "reconstruction-v1", status: "PENDING_REVIEW" },
      select: { status: true, previousTableId: true, nextTableId: true },
    });
    const financialPolicy = financialRetrievalPolicy(unitMap,
      new Set(pages.filter(page => page.qualityStatus === "CHECKS_PASSED").map(page => page.pageNumber)), continuations);

    // 3. Common chunk creation function.

    const addChunk = async (
      type: ChunkType,
      body: string,
      evidence: ChunkEvidence,
      prefix = ""
    ) => {

      if (!body.trim()) {
        return;
      }

      const parts = await this.splitText(
        body,
        prefix
      );

      const sourceUnitIds = [
        ...new Set(evidence.sourceUnitIds ?? []),
      ].sort();

      const pageNumbers = [
        ...new Set([
          ...(evidence.pageNumbers ?? []),

          ...sourceUnitIds.flatMap(
            (id:any) => unitMap.get(id)?.pageNumbers ?? []
          ),
        ]),
      ].sort((a, b) => a - b);

      const sourceNeedsReview =
        sourceUnitIds.some(
          (id:any) => unitMap.get(id)?.needsReview !== false
        );

      const pageNeedsReview =
        pageNumbers.some(
          (number) =>
            pageMap.get(number)?.qualityStatus !==
            "CHECKS_PASSED"
        );

      let offset = 0;

      for (const part of parts) {

        const content = prefix + part;

        const tokenCount =
          await this.embeddingService.countTokens(
            content
          );

        if (tokenCount > chunkingConfig.maxTokens) {
          throw new Error("Chunk exceeds token limit");
        }

        const contentSha256 = hash(content);

        const evidenceJson = JSON.stringify({
          sourceSha256: document.sourceSha256,
          documentSha256: document.sourceSha256,
          financialRevision: selection.revision,
          financialManifestHash: selection.manifestHash,
          financialRevisionHash: selection.documentFinancialHash,

          model: identity.model,
          modelDigest: identity.digest,
          embeddingContextLength: identity.contextLength,
          tokenizerStrategy,
          embeddingPrefixes,
          chunkingAlgorithm: chunkingConfig.algorithm,
          embeddingProvider: chunkingConfig.provider,
          embeddingDimensions: chunkingConfig.dimensions,
          semanticTask: "SEMANTIC_SIMILARITY",

          sourceUnitIds,

          bodyStart: offset,
          bodyEnd: offset + part.length,

          ...evidence.metadata,
        });

        const ordinal = chunks.length + 1;

        const record = {
          documentId: document.id,

          revision,

          type,
          content,
          contentSha256,
          tokenCount,
          ordinal,

          pageNumbers,
          sourceUnitIds,

          threadSegmentId:
            evidence.threadSegmentId ?? null,

          visualExtractionId:
            evidence.visualExtractionId ?? null,

          evidenceJson,

          needsReview:
            evidence.needsReview === true ||
            sourceNeedsReview ||
            pageNeedsReview ||
            (
              parts.length > 1 &&
              ["TABLE", "CHART"].includes(type)
            ),
        };

        chunks.push({
          ...record,

          chunkKey: chunkKey(record),
        });

        offset += part.length;
      }
    };

    // 4. Sort source units by physical reading order.

    const inScope = (pageNumbers: number[]) => options.maxPages === undefined ||
      pageNumbers.some(number => number <= options.maxPages!);
    const orderedUnits = units
      .filter(unit => inScope(unit.pageNumbers))
      .filter((unit) => unit.type !== "TABLE_CELL")
      .filter(unit => !options.primaryChunks || unit.type === "PICTURE")
      .sort(
        (a, b) =>
          (a.pageNumbers[0] ?? Number.MAX_SAFE_INTEGER) -
          (b.pageNumbers[0] ?? Number.MAX_SAFE_INTEGER) ||

          (a.readingOrder ?? Number.MAX_SAFE_INTEGER) -
          (b.readingOrder ?? Number.MAX_SAFE_INTEGER) ||

          a.id.localeCompare(b.id)
      );

    // 5. Narrative grouping state.

    let currentText: string[] = [];
    let currentIds: string[] = [];

    let currentVector: number[] | null = null;

    let currentPageKey = "";

    let sectionHeading: Unit | null = null;

    const sectionPrefix = async (heading: Unit | null) => {

      if (!heading?.rawText) {
        return "";
      }

      const prefix =
        `Section: ${heading.rawText.trim()}\n\n`;

      const tokens =
        await this.embeddingService.countTokens(prefix);

      return tokens <= 60 ? prefix : "";
    };
    const getSectionPrefix = () => sectionPrefix(sectionHeading);
    const isHeadingUnit = (unit: Unit) => /section_header|title|heading/i.test(unit.label);
    const pageKeyFor = (unit: Unit) => unit.pageNumbers.length === 1 ? String(unit.pageNumbers[0]) : unit.id;
    const prepared = new Map<string, string[]>();
    const semanticInputs: string[] = [];
    let plannedPage = "";
    let plannedHeading: Unit | null = null;
    for (const unit of orderedUnits) {
      const pageKey = pageKeyFor(unit);
      if (plannedPage !== pageKey) { plannedPage = pageKey; plannedHeading = null; }
      if (unit.type !== "TEXT" || !unit.rawText?.trim()) continue;
      if (isHeadingUnit(unit)) { plannedHeading = unit; continue; }
      if (unit.readingOrder === null || unit.pageNumbers.length !== 1) continue;
      const pieces = await this.splitText(unit.rawText, await sectionPrefix(plannedHeading));
      prepared.set(unit.id, pieces);
      semanticInputs.push(...pieces.filter(piece => piece.trim()));
    }
    let semanticCursor = 0;
    let pendingVectors: number[][] = [];
    const nextVector = async (piece: string) => {
      if (semanticInputs[semanticCursor] !== piece) throw new Error("Semantic batching order mismatch");
      if (!pendingVectors.length) {
        const batchSize = this.embeddingService.client.config.batchSize;
        pendingVectors = await this.embeddingService.embedBatch(
          semanticInputs.slice(semanticCursor, semanticCursor + batchSize), "SEMANTIC_SIMILARITY", options.signal);
      }
      semanticCursor++;
      return pendingVectors.shift()!;
    };
    const missingVisualPages = new Set(options.missingVisualPages ?? []);

    const flushNarrative = async () => {

      if (currentText.length === 0) {
        return;
      }

      await addChunk(
        "NARRATIVE",

        currentText.join("\n\n"),

        {
          sourceUnitIds: [
            ...currentIds,

            ...(sectionHeading
              ? [sectionHeading.id]
              : []),
          ],

          metadata: {
            strategy: "semantic",
            similarityThreshold:
              chunkingConfig.similarityThreshold,
          },
        },

        await getSectionPrefix()
      );

      currentText = [];
      currentIds = [];
      currentVector = null;
    };

    // 6. Meaning-based narrative processing.

    for (const unit of orderedUnits) {
      options.signal?.throwIfAborted();

      const pageKey = pageKeyFor(unit);

      if (pageKey !== currentPageKey) {

        await flushNarrative();

        sectionHeading = null;

        currentPageKey = pageKey;
      }

      if (unit.type === "TEXT") {

        const text = unit.rawText ?? "";

        if (!text.trim()) {

          await flushNarrative();

          await addChunk(
            "NARRATIVE",
            "[Empty extracted text unit]",
            {
              sourceUnitIds: [unit.id],
              needsReview: true,
            }
          );

          continue;
        }

        const isHeading = isHeadingUnit(unit);

        if (isHeading) {

          await flushNarrative();

          sectionHeading = unit;

          await addChunk(
            "NARRATIVE",
            text,
            {
              sourceUnitIds: [unit.id],

              metadata: {
                strategy: "section-heading",
              },
            }
          );

          continue;
        }

        // Unknown reading order must not cause
        // unrelated paragraphs to be merged.

        if (
          unit.readingOrder === null ||
          unit.pageNumbers.length !== 1
        ) {

          await flushNarrative();

          await addChunk(
            "NARRATIVE",
            text,
            {
              sourceUnitIds: [unit.id],
              needsReview: true,
            }
          );

          continue;
        }

        const prefix = await getSectionPrefix();

        const pieces = prepared.get(unit.id)!;

        for (const piece of pieces) {

          if (!piece.trim()) {
            // Preserve whitespace in an existing group.
            if (currentText.length > 0) {
              currentText.push(piece);
            }

            continue;
          }

          const vector = await nextVector(piece);

          const similarity = currentVector
            ? this.embeddingService.cosineSimilarity(
                currentVector,
                vector
              )
            : 1;

          const combined = [
            ...currentText,
            piece,
          ].join("\n\n");

          const combinedTokens =
            await this.embeddingService.countTokens(
              prefix + combined
            );

          const shouldSplit =
            currentText.length > 0 &&
            startsNewNarrative(similarity, combinedTokens);

          if (shouldSplit) {
            await flushNarrative();
          }

          currentText.push(piece);

          currentIds.push(unit.id);

          currentVector = vector;
        }

        continue;
      }

      // Do not merge narrative across tables or pictures.

      await flushNarrative();

      // 7. Structure-aware financial table chunking.

      if (unit.type === "TABLE") {

        const cells = units.filter(
          (cell) =>
            cell.type === "TABLE_CELL" &&
            cell.batchId === unit.batchId &&
            cell.parentSourceKey === unit.sourceKey
        );

        const rows = new Map<number, Unit[]>();

        for (const cell of cells) {

          const rowNumber = cell.rowStart ?? -1;

          const group = rows.get(rowNumber) ?? [];

          group.push(cell);

          rows.set(rowNumber, group);
        }

        if (rows.size === 0) {

          await addChunk(
            "TABLE",
            "[Table structure unavailable]",
            {
              sourceUnitIds: [unit.id],
              needsReview: true,
            }
          );
        }

        for (const [rowNumber, rowCells] of
          [...rows.entries()].sort(
            (a, b) => a[0] - b[0]
          )
        ) {

          rowCells.sort(
            (a, b) =>
              (a.columnStart ?? -1) -
              (b.columnStart ?? -1) ||

              a.id.localeCompare(b.id)
          );

          const rowPrefix =
            await getSectionPrefix() +
            `Financial table row ${rowNumber + 1}\n`;

          let rowLines: string[] = [];

          let rowSourceIds: string[] = [];
          let rowFinancialContext: FinancialContext[] = [];

          let rowNeedsReview = rowNumber < 0;

          const flushRow = async () => {

            if (rowLines.length === 0) {
              return;
            }

            await addChunk(
              "TABLE",

              rowLines.join("\n"),

              {
                sourceUnitIds: [
                  unit.id,
                  ...rowSourceIds,

                  ...(sectionHeading
                    ? [sectionHeading.id]
                    : []),
                ],

                needsReview: rowNeedsReview,

                metadata: {
                  strategy: "header-aware-row",
                  tableId: unit.id,
                  rowNumber,
                  financialCells: rowFinancialContext,
                },
              },

              rowPrefix
            );

            rowLines = [];
            rowSourceIds = [];
            rowFinancialContext = [];
            rowNeedsReview = rowNumber < 0;
          };

          for (const cell of rowCells) {

            const financial = financialMap.get(
              cell.id
            );

            const ids = [cell.id];

            let needsReview = cell.needsReview;

            let cellText: string;
            let financialContext: FinancialContext | undefined;

            if (financial) {
              const policy = financialPolicy(financial);
              const described = financialChunkCell(financial, policy);
              ids.push(...policy.sourceIds);
              cellText = described.text;
              financialContext = {
                ...described.evidence,
                context: financial.contextUnitIds.map(id => {
                  const source = unitMap.get(id);
                  return { id, label: source?.label ?? null, text: source?.rawText ?? null, pages: source?.pageNumbers ?? [] };
                }),
              };
              needsReview ||= policy.needsReview;

            } else {

              const role =
                cell.isColumnHeader ||
                cell.isRowHeader
                  ? "Header"
                  : "Cell";

              cellText =
                `${role}: ${cell.rawText || "[empty]"}`;

              needsReview =
                needsReview ||
                role === "Cell";
            }

            const combined = [
              ...rowLines,
              cellText,
            ].join("\n");

            if (
              rowLines.length > 0 &&

              await this.embeddingService.countTokens(
                rowPrefix + combined
              ) > chunkingConfig.maxTokens
            ) {
              await flushRow();
            }

            rowLines.push(cellText);

            rowSourceIds.push(...ids);
            if (financialContext) rowFinancialContext.push(financialContext);

            rowNeedsReview =
              rowNeedsReview || needsReview;
          }

          await flushRow();
        }

        continue;
      }

      // 8. Preserve detected pictures.

      if (unit.type === "PICTURE") {
        const missing = unit.pageNumbers.filter(number => missingVisualPages.has(number));
        const picture = JSON.parse(unit.rawJson) as { captions?: { $ref?: string }[] };
        const captionRefs = new Set(Array.isArray(picture.captions) ? picture.captions.map(caption => caption?.$ref) : []);
        const captions = units.filter(source => source.batchId === unit.batchId && captionRefs.has(source.sourceKey));

        await addChunk(
          "PICTURE",

          [unit.rawText?.trim() || "Detected visual content.",
            ...captions.flatMap(caption => caption.rawText ? ["Caption: " + caption.rawText] : []),
            ...(missing.length ? ["Visual extraction missing on page(s) " + missing.join(", ") + "."] : []),
          ].join("\n"),

          {
            sourceUnitIds: [unit.id, ...captions.map(caption => caption.id)],

            needsReview: true,

            metadata: {
              strategy: "visual-reference",
              missingVisualPages: missing,
            },
          }
        );
      }
    }

    await flushNarrative();

    // 9. Chunk extracted chart data.

    const visuals =
      await prisma.pageVisualExtraction.findMany({
        where: {
          page: {
            documentId: document.id,
          },

          status: "COMPLETE",

          modelPreset: doclingConfig.chartPreset,

          revision: doclingConfig.visualRevision,
        },

        include: {
          page: true,
        },

        orderBy: [
          { pageId: "asc" },
          { id: "asc" },
        ],
      });

    const visualPages = new Set<string>();

    for (const visual of visuals.filter(visual => inScope([visual.page.pageNumber]))) {

      if (visualPages.has(visual.pageId)) {
        throw new Error(
          "Multiple visual versions require selection"
        );
      }

      visualPages.add(visual.pageId);

      if (
        !visual.rawJson ||
        hash(visual.rawJson) !== visual.rawSha256
      ) {
        throw new Error("Invalid visual extraction hash");
      }

      const result = JSON.parse(visual.rawJson);

      const pictures =
        result.document?.json_content?.pictures;
      const visualTexts = new Map<string, string>(
        (Array.isArray(result.document?.json_content?.texts) ? result.document.json_content.texts : [])
          .flatMap((text: { self_ref?: unknown; text?: unknown }) =>
            typeof text?.self_ref === "string" && typeof text?.text === "string" ? [[text.self_ref, text.text]] : []),
      );

      if (!Array.isArray(pictures)) {
        throw new Error("Invalid visual response");
      }

      let chartCount = 0;

      for (
        let index = 0;
        index < pictures.length;
        index++
      ) {

        const picture = pictures[index];
        const captions: string[] = (Array.isArray(picture?.captions) ? picture.captions : [])
          .flatMap((caption: { $ref?: string }) => {
            const text = caption?.$ref ? visualTexts.get(caption.$ref) : undefined;
            return text ? [text] : [];
          });

        const data =
          picture.meta?.tabular_chart?.chart_data;

        if (
          !Array.isArray(data?.table_cells) ||
          data.table_cells.length === 0
        ) {
          continue;
        }

        chartCount++;

        const chartCells =
          data.table_cells as Record<string, unknown>[];

        const headers = chartCells.filter(
          (cell) => cell.column_header === true
        );

        const headerText = headers
          .map(
            (cell) => String(cell.text ?? "")
          )
          .join(" | ");

        const rows = new Map<number, string[]>();

        for (
          let i = 0;
          i < chartCells.length;
          i++
        ) {

          const cell = chartCells[i]!;

          const row =
            typeof cell.start_row_offset_idx === "number"
              ? cell.start_row_offset_idx
              : i;

          const column =
            cell.start_col_offset_idx ?? "unknown";

          const value =
            typeof cell.text === "string"
              ? cell.text
              : JSON.stringify(cell);

          const values = rows.get(row) ?? [];

          values.push(
            `Column ${column}: ${value}`
          );

          rows.set(row, values);
        }

        for (const [row, values] of
          [...rows.entries()].sort(
            (a, b) => a[0] - b[0]
          )
        ) {

          await addChunk(
            "CHART",

            [
              ...captions.map(caption => "Chart caption: " + caption),
              `Extracted headers: ${headerText || "Unresolved"}`,

              `Chart row ${row}: ${values.join(" | ")}`,

              "Chart values are unverified model readings and may be approximate.",
            ].join("\n"),

            {
              pageNumbers: [
                visual.page.pageNumber,
              ],

              visualExtractionId: visual.id,

              needsReview: true,

              metadata: {
                strategy: "chart-row",

                pictureIndex: index,

                pictureReference:
                  picture.self_ref ?? null,

                rawSha256: visual.rawSha256,
                captions,

                row,
              },
            },

            "Chart extraction candidate\n"
          );
        }
      }

      if (chartCount !== visual.chartCount) {
        throw new Error("Chart count mismatch");
      }
    }

    // 10. Email message-based chunking.

    const segments =
      await prisma.emailThreadSegment.findMany({
        where: {
          emailId,
          revision: "thread-v1",
        },

        orderBy: {
          ordinal: "asc",
        },
      });

    for (const segment of options.primaryChunks ? [] : segments) {

      await addChunk(
        "EMAIL",

        segment.rawText.trim()
          ? segment.rawText
          : "[Empty email segment]",

        {
          threadSegmentId: segment.id,

          needsReview: segment.needsReview,

          metadata: {
            strategy: "email-message",

            ordinal: segment.ordinal,

            messageType: segment.type,

            sender: segment.sender,
            recipients: segment.recipients,
            subject: segment.subject,
            attributionRaw: segment.attributionRaw,
            reviewReasons: segment.reviewReasons,
            authority: segment.type === "CURRENT_MESSAGE" ? "current-message" : "historical-content",

            sentAt:
              segment.sentAt?.toISOString() ?? null,

            dateRaw: segment.dateRaw,

            sourceStart: segment.sourceStart,
            sourceEnd: segment.sourceEnd,

            sourceSha256: segment.sourceSha256,
          },
        },

        `Email segment ${segment.ordinal} (${segment.type === "CURRENT_MESSAGE" ? "current message" : "historical content"})\n`
      );
    }

    for (const item of (options.report?.recoveryEvidence ?? []).filter(entry => inScope([entry.page]))) {
      await addChunk("NARRATIVE", item.text, { pageNumbers: [item.page], needsReview: true,
        metadata: { strategy: "review-only-ocr-recovery", recoveryId: item.id, recoveryRawSha256: item.rawSha256 } },
      "Supplementary OCR recovery (requires review)\n");
    }

    // 11. Verify that every source unit is represented.

    const coveredUnits = new Set(
      chunks.flatMap(
        (chunk) => chunk.sourceUnitIds
      )
    );

    const missingUnits = units.filter(unit => inScope(unit.pageNumbers)).filter(
      (unit) => !coveredUnits.has(unit.id)
    );

    if (missingUnits.length > 0) {
      throw new Error(
        `${missingUnits.length} source units are not covered`
      );
    }
    if (semanticCursor !== semanticInputs.length || units.some(unit =>
      inScope(unit.pageNumbers) && isDataCell(unit) && !financialMap.has(unit.id))) {
      throw new Error("Incomplete semantic input or Financial V6 coverage");
    }

    const coveredSegments = new Set(
      chunks
        .map((chunk) => chunk.threadSegmentId)
        .filter(Boolean)
    );

    if (
      segments.some(
        (segment) =>
          !coveredSegments.has(segment.id)
      )
    ) {
      throw new Error("Incomplete email chunk coverage");
    }

    return chunks;
  }
}
