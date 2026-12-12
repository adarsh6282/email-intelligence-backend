import type {
  TableStructure,
  TableContinuationInput,
} from "../types/semantic-reconstruction.types";

export const RECONSTRUCTION_REVISION =
  "reconstruction-v1";

export class SemanticReconstructionService {

  private normalizeHeader(text: string): string {
    return text
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  private getHeaderSignature(
    table: TableStructure
  ): string {

    const headers = table.headers
      .map((header) => ({
        text: this.normalizeHeader(header.text),

        rowStart: header.rowStart,

        columnStart: header.columnStart,
        columnEnd: header.columnEnd,
      }))
      .filter((header) => header.text.length > 0)
      .sort(
        (a, b) =>
          a.rowStart - b.rowStart ||
          a.columnStart - b.columnStart ||
          a.columnEnd - b.columnEnd
      );

    return JSON.stringify(headers);
  }

  detectContinuations(
    documentId: string,
    tables: TableStructure[],
    totalPages: number
  ) {

    const tablesByPage =
      new Map<number, TableStructure[]>();

    const ambiguousPages = new Set<number>();

    // 1. Group tables by physical page

    for (const table of tables) {

      if (table.pageNumbers.length !== 1) {

        for (const page of table.pageNumbers) {
          ambiguousPages.add(page);
        }

        continue;
      }

      const pageNumber = table.pageNumbers[0]!;

      if (table.readingOrder === null) {
        ambiguousPages.add(pageNumber);
        continue;
      }

      const pageTables =
        tablesByPage.get(pageNumber) ?? [];

      pageTables.push(table);

      tablesByPage.set(pageNumber, pageTables);
    }

    // 2. Preserve table reading order

    for (const pageTables of tablesByPage.values()) {

      pageTables.sort(
        (a, b) =>
          a.readingOrder! - b.readingOrder!
      );
    }

    const candidates: TableContinuationInput[] = [];

    // 3. Compare adjacent physical pages

    for (
      let pageNumber = 1;
      pageNumber < totalPages;
      pageNumber++
    ) {

      if (
        ambiguousPages.has(pageNumber) ||
        ambiguousPages.has(pageNumber + 1)
      ) {
        continue;
      }

      const previousTables =
        tablesByPage.get(pageNumber);

      const nextTables =
        tablesByPage.get(pageNumber + 1);

      if (
        !previousTables?.length ||
        !nextTables?.length
      ) {
        continue;
      }

      // Last table from previous page

      const previous =
        previousTables[previousTables.length - 1]!;

      // First table from next page

      const next = nextTables[0]!;

      // 4. Compare column structures

      if (
        previous.columnCount < 2 ||
        previous.columnCount !== next.columnCount
      ) {
        continue;
      }

      // 5. Compare table headers

      const previousSignature =
        this.getHeaderSignature(previous);

      const nextSignature =
        this.getHeaderSignature(next);

      const previousHasHeaders =
        previousSignature !== "[]";

      const nextHasHeaders =
        nextSignature !== "[]";

      if (!previousHasHeaders) {
        continue;
      }

      const headersMatch =
        previousHasHeaders &&
        nextHasHeaders &&
        previousSignature === nextSignature;

      const nextHeadersMissing =
        previousHasHeaders && !nextHasHeaders;

      // Do not associate conflicting explicit headers

      if (!headersMatch && !nextHeadersMissing) {
        continue;
      }

      // 6. Record evidence

      const reasons = [
        "Adjacent physical pages",
        "Last and first table on adjacent pages",
        "Matching column counts",
      ];

      if (headersMatch) {
        reasons.push("Matching extracted headers");
      }

      if (nextHeadersMissing) {
        reasons.push(
          "Next table has no detected column headers"
        );
      }

      reasons.push(
        "Original visual evidence requires verification"
      );

      candidates.push({
        documentId,

        previousTableId: previous.id,
        nextTableId: next.id,

        previousPage: pageNumber,
        nextPage: pageNumber + 1,

        previousBatchHash: previous.batchHash,
        nextBatchHash: next.batchHash,

        revision: RECONSTRUCTION_REVISION,

        evidenceJson: JSON.stringify({
          columnCount: previous.columnCount,

          previousHeaders: previous.headers,
          nextHeaders: next.headers,

          headersMatch,
          nextHeadersMissing,

          reasons,
        }),
      });
    }

    return {
      candidates,
      ambiguousPages: [...ambiguousPages].sort(
        (a, b) => a - b
      ),
    };
  }
}