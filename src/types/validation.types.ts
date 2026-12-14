export interface ValidationIssue {
  severity: "BLOCKING" | "REVIEW";

  code: string;

  message: string;

  sourceId?: string;

  pageNumber?: number;
}

export interface ValidationReport {
  chunkRevision?: string;
  recoveryEvidence?: { id: string; page: number; rawSha256: string; text: string }[];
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
  financialRevision: "financial-v6" | null;
  financialManifestHash: string | null;
  financialRevisionHash: string | null;
  financialCoverage: {
    expected: number;
    covered: number;
    candidates: number;
    needsReview: number;
    missing: number;
    nonNumeric: number;
  };
  retrievalEligible: boolean;
  financialCalculation: {
    normalizedMonetaryCandidates: number;
    restrictedRecords: number;
    verifiedCalculationInputs: number;
  };
  threadSegments: number;

  blockingCount: number;
  reviewCount: number;

  issues: ValidationIssue[];
}
