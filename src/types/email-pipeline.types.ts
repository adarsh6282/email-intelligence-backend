export interface ProcessingProgress {
  id: string;
  emailId: string;
  status: string;
  currentStage: string;
  completedStages: string[];
  documentId: string | null;
  totalPages: number;
  extractedPages: number;
  normalizedBatches: number;
  generatedChunks: number;
  indexedChunks: number;
  reviewIssueCount: number | null;
  validationStatus: "BLOCKED" | "REVIEW_REQUIRED" | "CHECKS_PASSED" | null;
  retrievalEligible: boolean;
  error: { code: string; message: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailListItem {
  id: string;
  originalFilename: string | null;
  subject: string | null;
  sender: string | null;
  sentAt: Date | null;
  createdAt: Date;
  job: { status: string } | null;
}

export interface EmailDetails extends EmailListItem {
  recipients: string | null;
  bodyText: string | null;
  attachments: { id: string; filename: string | null; mediaType: string | null;
    document: { id: string; totalPages: number; filename: string | null; sourceSha256: string } | null }[];
}
