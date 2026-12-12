export type ChunkType =
  | "NARRATIVE"
  | "TABLE"
  | "CHART"
  | "PICTURE"
  | "EMAIL";

export interface ChunkInput {
  documentId: string;
  chunkKey: string;
  revision: string;

  type: ChunkType;

  content: string;
  contentSha256: string;

  tokenCount: number;
  ordinal: number;

  pageNumbers: number[];
  sourceUnitIds: string[];

  threadSegmentId: string | null;
  visualExtractionId: string | null;

  evidenceJson: string;

  needsReview: boolean;
}

export interface ChunkEvidence {
  sourceUnitIds?: string[];
  pageNumbers?: number[];

  threadSegmentId?: string;
  visualExtractionId?: string;

  needsReview?: boolean;

  metadata?: Record<string, unknown>;
}