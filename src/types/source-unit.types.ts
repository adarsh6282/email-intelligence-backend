export interface SourceUnitInput {
  batchId: string;
  sourceKey: string;
  parentSourceKey: string | null;

  type: "TEXT" | "TABLE" | "TABLE_CELL" | "PICTURE";

  label: string;

  pageNumbers: number[];
  readingOrder: number | null;

  rawText: string | null;
  cleanText: string | null;

  rowStart: number | null;
  rowEnd: number | null;

  columnStart: number | null;
  columnEnd: number | null;

  isColumnHeader: boolean | null;
  isRowHeader: boolean | null;

  provenanceJson: string;
  rawJson: string;

  needsReview: boolean;
  reviewReasons: string[];
}