export interface EmailThreadInput {
  id: string;

  sender: string | null;
  subject: string | null;
  sentAt: Date | null;

  bodyText: string;
}

export interface ThreadSegmentInput {
  emailId: string;

  ordinal: number;
  revision: string;

  type:
    | "CURRENT_MESSAGE"
    | "QUOTED_MESSAGE"
    | "UNATTRIBUTED";

  sender: string | null;
  recipients: string | null;
  subject: string | null;

  dateRaw: string | null;
  sentAt: Date | null;
  attributionRaw: string | null;

  rawText: string;

  sourceStart: number;
  sourceEnd: number;
  sourceSha256: string;

  needsReview: boolean;
  reviewReasons: string[];
}