export interface TableHeader {
  text: string;
  rowStart: number;
  columnStart: number;
  columnEnd: number;
}

export interface TableStructure {
  id: string;
  batchId: string;
  batchHash: string;

  pageNumbers: number[];
  readingOrder: number | null;

  rowCount: number;
  columnCount: number;

  headers: TableHeader[];
}

export interface TableContinuationInput {
  documentId: string;

  previousTableId: string;
  nextTableId: string;

  previousPage: number;
  nextPage: number;

  previousBatchHash: string;
  nextBatchHash: string;

  revision: string;

  evidenceJson: string;
}