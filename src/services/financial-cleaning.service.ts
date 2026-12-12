import { parseFinancialValue } from "../utils/financial-parser";

interface Cell {
  id: string;

  parentSourceKey: string | null;

  rawText: string | null;

  pageNumbers: number[];

  rowStart: number | null;
  rowEnd: number | null;

  columnStart: number | null;
  columnEnd: number | null;

  isColumnHeader: boolean | null;
  isRowHeader: boolean | null;

  needsReview: boolean;
  reviewReasons: string[];
}

export const FINANCIAL_REVISION = "financial-v1";

export class FinancialCleaningService {

  normalizeCells(
    cells: Cell[],
    extractionHash: string
  ) {

    // 1. Group cells by their parent table

    const tables = new Map<string, Cell[]>();

    for (const cell of cells) {
      if (!cell.parentSourceKey) {
        throw new Error("Table cell parent is missing");
      }

      const group =
        tables.get(cell.parentSourceKey) ?? [];

      group.push(cell);

      tables.set(cell.parentSourceKey, group);
    }

    const records = [];

    // 2. Process individual tables

    for (const tableCells of tables.values()) {

      tableCells.sort(
        (a, b) =>
          (a.rowStart ?? 0) -
          (b.rowStart ?? 0) ||

          (a.columnStart ?? 0) -
          (b.columnStart ?? 0) ||

          a.id.localeCompare(b.id)
      );

      for (const cell of tableCells) {

        // Headers remain available in SourceUnit

        if (
          cell.isColumnHeader ||
          cell.isRowHeader
        ) {
          continue;
        }

        if (
          cell.rowStart === null ||
          cell.rowEnd === null ||
          cell.columnStart === null ||
          cell.columnEnd === null
        ) {
          throw new Error("Invalid table cell position");
        }

        const rowStart = cell.rowStart;
        const rowEnd = cell.rowEnd;

        const columnStart = cell.columnStart;
        const columnEnd = cell.columnEnd;

        // 3. Find column headers above the cell

        const columnHeaders = tableCells.filter(
          (header) =>
            header.isColumnHeader === true &&

            header.rowEnd !== null &&
            header.columnStart !== null &&
            header.columnEnd !== null &&

            header.rowEnd <= rowStart &&

            header.columnStart < columnEnd &&
            header.columnEnd > columnStart
        );

        // 4. Find row headers to the left

        const rowHeaders = tableCells.filter(
          (header) =>
            header.isRowHeader === true &&

            header.columnEnd !== null &&
            header.rowStart !== null &&
            header.rowEnd !== null &&

            header.columnEnd <= columnStart &&

            header.rowStart < rowEnd &&
            header.rowEnd > rowStart
        );

        const rowTexts = rowHeaders
          .map((header) => header.rawText ?? "")
          .filter(Boolean);

        const columnTexts = columnHeaders
          .map((header) => header.rawText ?? "")
          .filter(Boolean);

        const headers = [
          ...rowHeaders,
          ...columnHeaders,
        ];

        // 5. Parse original financial value

        const parsed = parseFinancialValue(
          cell.rawText ?? "",
          [...rowTexts, ...columnTexts]
        );

        const reasons = new Set<string>([
          ...cell.reviewReasons,
          ...parsed.reviewReasons,
        ]);

        if (parsed.kind === "NUMERIC") {

          if (rowTexts.length === 0) {
            reasons.add("Row heading unresolved");
          }

          if (columnTexts.length === 0) {
            reasons.add("Column heading unresolved");
          }

          if (
            columnEnd - columnStart > 1 ||
            rowEnd - rowStart > 1
          ) {
            reasons.add("Merged data cell requires review");
          }
        }

        if (headers.some((header) => header.needsReview)) {
          reasons.add("Associated header requires review");
        }

        if (cell.pageNumbers.length !== 1) {
          reasons.add("Ambiguous physical page location");
        }

        // 6. Determine candidate status

        const status =
          parsed.kind === "MISSING"
            ? "MISSING" as const

            : parsed.kind === "NON_NUMERIC"
              ? "NON_NUMERIC" as const

              : reasons.size > 0
                ? "NEEDS_REVIEW" as const

                : "CANDIDATE" as const;

        // 7. Create normalized financial record

        records.push({
          sourceUnitId: cell.id,

          revision: FINANCIAL_REVISION,

          extractionHash,

          rawValue: cell.rawText ?? "",

          numericValue: parsed.numericValue,
          scaledValue: parsed.scaledValue,

          currency: parsed.currency,
          scale: parsed.scale,

          isPercentage: parsed.isPercentage,

          rowHeaders: rowTexts,
          columnHeaders: columnTexts,

          headerUnitIds: [
            ...new Set(
              headers.map((header) => header.id)
            ),
          ],

          pageNumbers: cell.pageNumbers,

          status,

          reviewReasons: [...reasons],
        });
      }
    }

    return records;
  }
}