export interface ValidationIssue {
  severity: "BLOCKING" | "REVIEW";

  code: string;

  message: string;

  sourceId?: string;

  pageNumber?: number;
}

export interface ValidationReport {
  documentId: string;

  sourceSha256: string;

  revision: string;

  status:
    | "BLOCKED"
    | "REVIEW_REQUIRED"
    | "CHECKS_PASSED";

  totalPages: number;
  checkedPages: number;

  totalBatches: number;
  normalizedBatches: number;

  financialCells: number;
  threadSegments: number;

  blockingCount: number;
  reviewCount: number;

  issues: ValidationIssue[];
}