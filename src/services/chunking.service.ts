import { createHash } from "node:crypto";

import { prisma } from "../config/database";
import { chunkingConfig } from "../config/chunking";
import { doclingConfig } from "../config/docling";

import { EmbeddingService } from "./embedding.service";

import type {
  ChunkInput,
  ChunkType,
  ChunkEvidence,
} from "../types/chunking.types";

const hash = (value: string) =>
  createHash("sha256")
    .update(value, "utf8")
    .digest("hex");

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

    if (count <= chunkingConfig.maxTokens) {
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
    emailId: string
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

    const chunks: ChunkInput[] = [];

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

    const financialCells =
      await prisma.financialCell.findMany({
        where: {
          revision: "financial-v1",
          sourceUnit: {
            batch: {
              documentId: document.id,
            },
          },
        },
      });

    const financialMap = new Map(
      financialCells.map((cell) => [
        cell.sourceUnitId,
        cell,
      ])
    );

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

          model: chunkingConfig.model,
          modelRevision: chunkingConfig.modelRevision,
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

          revision: chunkingConfig.revision,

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

          chunkKey: hash(JSON.stringify(record)),
        });

        offset += part.length;
      }
    };

    // 4. Sort source units by physical reading order.

    const orderedUnits = units
      .filter((unit) => unit.type !== "TABLE_CELL")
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

    const getSectionPrefix = async () => {

      if (!sectionHeading?.rawText) {
        return "";
      }

      const prefix =
        `Section: ${sectionHeading.rawText.trim()}\n\n`;

      const tokens =
        await this.embeddingService.countTokens(prefix);

      return tokens <= 60 ? prefix : "";
    };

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

      const pageKey =
        unit.pageNumbers.length === 1
          ? String(unit.pageNumbers[0])
          : unit.id;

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

        const isHeading =
          /section_header|title|heading/i.test(
            unit.label ?? ""
          );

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

        const pieces = await this.splitText(
          text,
          prefix
        );

        for (const piece of pieces) {

          if (!piece.trim()) {
            // Preserve whitespace in an existing group.
            if (currentText.length > 0) {
              currentText.push(piece);
            }

            continue;
          }

          const vector =
  await this.embeddingService.embed(
    piece,
    "SEMANTIC_SIMILARITY"
  );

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
            (
              similarity <
                chunkingConfig.similarityThreshold ||

              combinedTokens >
                chunkingConfig.maxTokens
            );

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
                },
              },

              rowPrefix
            );

            rowLines = [];
            rowSourceIds = [];
            rowNeedsReview = rowNumber < 0;
          };

          for (const cell of rowCells) {

            const financial = financialMap.get(
              cell.id
            );

            const ids = [cell.id];

            let needsReview = cell.needsReview;

            let cellText: string;

            if (financial) {

              ids.push(
                ...financial.headerUnitIds
              );

              cellText = [
                `Row: ${financial.rowHeaders.join(" / ") || "Unresolved"}`,

                `Column: ${financial.columnHeaders.join(" / ") || "Unresolved"}`,

                `Original value: ${financial.rawValue || "[empty]"}`,

                `Currency: ${financial.currency ?? "Unresolved"}`,

                `Scale: ${financial.scale ?? "Unresolved"}`,

                `Status: ${financial.status}`,

                ...(financial.scaledValue !== null &&
                    financial.status === "CANDIDATE"
                  ? [
                      `Candidate normalized value: ${financial.scaledValue}`,
                    ]
                  : []),
              ].join(" | ");

              needsReview =
                needsReview ||
                financial.status !== "CANDIDATE";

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

            rowNeedsReview =
              rowNeedsReview || needsReview;
          }

          await flushRow();
        }

        continue;
      }

      // 8. Preserve detected pictures.

      if (unit.type === "PICTURE") {

        await addChunk(
          "PICTURE",

          unit.rawText?.trim() ||
            "Detected visual content. Refer to the original page for interpretation.",

          {
            sourceUnitIds: [unit.id],

            needsReview: true,

            metadata: {
              strategy: "visual-reference",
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

    for (const visual of visuals) {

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

    for (const segment of segments) {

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

            sentAt:
              segment.sentAt?.toISOString() ?? null,

            dateRaw: segment.dateRaw,

            sourceStart: segment.sourceStart,
            sourceEnd: segment.sourceEnd,

            sourceSha256: segment.sourceSha256,
          },
        },

        `Email segment ${segment.ordinal} (${segment.type})\n`
      );
    }

    // 11. Verify that every source unit is represented.

    const coveredUnits = new Set(
      chunks.flatMap(
        (chunk) => chunk.sourceUnitIds
      )
    );

    const missingUnits = units.filter(
      (unit) => !coveredUnits.has(unit.id)
    );

    if (missingUnits.length > 0) {
      throw new Error(
        `${missingUnits.length} source units are not covered`
      );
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