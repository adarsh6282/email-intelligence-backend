import type { SourceUnitInput } from "../types/source-unit.types";

type JsonObject = Record<string, unknown>;

const asObject = (value: unknown): JsonObject => {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error("Invalid Docling object");
  }

  return value as JsonObject;
};

const asArray = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) {
    throw new Error("Expected an array");
  }

  return value;
};

const asString = (value: unknown): string => {
  if (typeof value !== "string") {
    throw new Error("Expected a string");
  }

  return value;
};

const asInteger = (value: unknown): number => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value)
  ) {
    throw new Error("Expected an integer");
  }

  return value;
};

export class NormalizationService {
  // Clean whitespace without changing financial values

  private cleanText(text: string): string {
    return text
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+/g, " ")
      .trim();
  }

  // Extract original physical page numbers

  private getPageNumbers(
    item: JsonObject,
    startPage: number,
    endPage: number
  ): number[] {
    const provenance = asArray(item.prov ?? []);

    const pageNumbers = provenance.map((value) => {
      const prov = asObject(value);

      const page = asInteger(prov.page_no);

      if (page < startPage || page > endPage) {
        throw new Error(
          `Page ${page} is outside the batch range`
        );
      }

      return page;
    });

    return [...new Set(pageNumbers)].sort(
      (a, b) => a - b
    );
  }

  // Resolve document reading order

  private getReadingOrder(
    document: JsonObject
  ): Map<string, number> {
    const items = new Map<string, JsonObject>();

    const readingOrder = new Map<string, number>();

    const visited = new Set<string>();

    for (const collection of [
      "texts",
      "tables",
      "pictures",
      "groups",
    ]) {
      for (const value of asArray(
        document[collection] ?? []
      )) {
        const item = asObject(value);

        const ref = asString(item.self_ref);

        if (items.has(ref)) {
          throw new Error(`Duplicate item reference: ${ref}`);
        }

        items.set(ref, item);
      }
    }

    let position = 0;

    const visit = (item: JsonObject) => {
      const ref =
        typeof item.self_ref === "string"
          ? item.self_ref
          : null;

      if (ref) {
        if (visited.has(ref)) return;

        visited.add(ref);
        readingOrder.set(ref, position++);
      }

      for (const value of asArray(
        item.children ?? []
      )) {
        const child = asObject(value);

        const childRef = asString(child.$ref);

        const target = items.get(childRef);

        if (target) {
          visit(target);
        }
      }
    };

    if (document.body) {
      visit(asObject(document.body));
    }

    if (document.furniture) {
      visit(asObject(document.furniture));
    }

    return readingOrder;
  }

  // Convert an extraction batch to source units

  normalizeBatch(
    batchId: string,
    rawJson: string,
    startPage: number,
    endPage: number
  ): SourceUnitInput[] {
    const response = asObject(JSON.parse(rawJson));

    if (response.status !== "success") {
      throw new Error("Invalid extraction status");
    }

    const document = asObject(
      asObject(response.document).json_content
    );

    const readingOrder =
      this.getReadingOrder(document);

    const units: SourceUnitInput[] = [];

    const createUnit = (
      item: JsonObject,
      type: SourceUnitInput["type"],
      text: string | null
    ): SourceUnitInput => {
      const sourceKey = asString(item.self_ref);

      const pageNumbers = this.getPageNumbers(
        item,
        startPage,
        endPage
      );

      const reasons: string[] = [];

      if (pageNumbers.length === 0) {
        reasons.push("Missing page provenance");
      }

      const provenance = asArray(item.prov ?? []);

      if (
        provenance.length === 0 ||
        provenance.some((value) => {
          const bbox = asObject(value).bbox;

          if (!bbox || typeof bbox !== "object") {
            return true;
          }

          const box = asObject(bbox);

          return (
            !["l", "t", "r", "b"].every(
              (key) =>
                typeof box[key] === "number" &&
                Number.isFinite(box[key])
            ) ||
            typeof box.coord_origin !== "string"
          );
        })
      ) {
        reasons.push("Missing or invalid bounding box");
      }

      if (!readingOrder.has(sourceKey)) {
        reasons.push("Reading order unresolved");
      }

      const parent = item.parent
        ? asObject(item.parent)
        : null;

      return {
        batchId,
        sourceKey,

        parentSourceKey:
          typeof parent?.$ref === "string"
            ? parent.$ref
            : null,

        type,

        label: asString(item.label),

        pageNumbers,

        readingOrder:
          readingOrder.get(sourceKey) ?? null,

        rawText: text,

        cleanText:
          text === null
            ? null
            : this.cleanText(text),

        rowStart: null,
        rowEnd: null,

        columnStart: null,
        columnEnd: null,

        isColumnHeader: null,
        isRowHeader: null,

        provenanceJson: JSON.stringify(provenance),

        rawJson: JSON.stringify(item),

        needsReview: reasons.length > 0,

        reviewReasons: reasons,
      };
    };

    // 1. Normalize text blocks

    for (const value of asArray(document.texts)) {
      const item = asObject(value);

      units.push(
        createUnit(
          item,
          "TEXT",
          asString(item.text)
        )
      );
    }

    // 2. Normalize tables and table cells

    for (const value of asArray(document.tables)) {
      const table = asObject(value);

      const tableUnit = createUnit(
        table,
        "TABLE",
        null
      );

      units.push(tableUnit);

      const data = asObject(table.data);

      const numRows = asInteger(data.num_rows);
      const numCols = asInteger(data.num_cols);

      const cells = asArray(data.table_cells);

      for (let index = 0; index < cells.length; index++) {
        const cell = asObject(cells[index]);

        const rawText = asString(cell.text);

        const rowStart = asInteger(
          cell.start_row_offset_idx
        );

        const rowEnd = asInteger(
          cell.end_row_offset_idx
        );

        const columnStart = asInteger(
          cell.start_col_offset_idx
        );

        const columnEnd = asInteger(
          cell.end_col_offset_idx
        );

        // Validate cell positions and merged-cell spans

        if (
          rowStart < 0 ||
          columnStart < 0 ||
          rowEnd <= rowStart ||
          columnEnd <= columnStart ||
          rowEnd > numRows ||
          columnEnd > numCols
        ) {
          throw new Error("Invalid table cell coordinates");
        }

        const reasons: string[] = [
          ...tableUnit.reviewReasons,
        ];

        if (!cell.bbox) {
          reasons.push("Missing cell bounding box");
        }

        if (tableUnit.pageNumbers.length !== 1) {
          reasons.push("Cell page location is ambiguous");
        }

        units.push({
          batchId,

          sourceKey:
            `${tableUnit.sourceKey}/data/table_cells/${index}`,

          parentSourceKey: tableUnit.sourceKey,

          type: "TABLE_CELL",

          label: "table_cell",

          pageNumbers: tableUnit.pageNumbers,

          readingOrder: tableUnit.readingOrder,

          rawText,

          cleanText: this.cleanText(rawText),

          rowStart,
          rowEnd,
          columnStart,
          columnEnd,

          isColumnHeader:
            typeof cell.column_header === "boolean"
              ? cell.column_header
              : null,

          isRowHeader:
            typeof cell.row_header === "boolean"
              ? cell.row_header
              : null,

          provenanceJson: JSON.stringify({
            tableProvenance: table.prov ?? [],
            cellBoundingBox: cell.bbox ?? null,
          }),

          rawJson: JSON.stringify(cell),

          needsReview: reasons.length > 0,

          reviewReasons: reasons,
        });
      }
    }

    // 3. Normalize pictures and charts

    for (const value of asArray(document.pictures)) {
      const picture = asObject(value);

      const unit = createUnit(
        picture,
        "PICTURE",
        null
      );

      unit.needsReview = true;

      unit.reviewReasons.push(
        "Visual content extraction pending"
      );

      units.push(unit);
    }

    // 4. Prevent duplicate source keys

    const keys = new Set(
      units.map((unit) => unit.sourceKey)
    );

    if (keys.size !== units.length) {
      throw new Error("Duplicate source unit keys");
    }

    return units;
  }
}