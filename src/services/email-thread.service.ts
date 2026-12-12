import { createHash } from "node:crypto";

import type {
  EmailThreadInput,
  ThreadSegmentInput,
} from "../types/email-thread.types";

export const THREAD_REVISION = "thread-v1";

export class EmailThreadService {

  private stripQuote(line: string): string {
    return line
      .replace(/^\s*(?:>\s*)+/, "")
      .trim();
  }

  private isSeparator(line: string): boolean {

    const text = this.stripQuote(line);

    return (
      /^-{2,}\s*Original Message\s*-{2,}$/i.test(text) ||

      /^-{2,}\s*Forwarded message\s*-{2,}$/i.test(text) ||

      /^Begin forwarded message:\s*$/i.test(text) ||

      /^On\s+.+\s+wrote:\s*$/i.test(text)
    );
  }

  private isHeaderBlock(
    lines: string[],
    index: number
  ): boolean {

    const current = this.stripQuote(
      lines[index] ?? ""
    );

    if (!/^From\s*:/i.test(current)) {
      return false;
    }

    const nearby = lines
      .slice(index, index + 8)
      .map((line) => this.stripQuote(line));

    const hasDate = nearby.some(
      (line) => /^(Sent|Date)\s*:/i.test(line)
    );

    const hasAdditionalHeader = nearby.some(
      (line) => /^(To|Subject)\s*:/i.test(line)
    );

    return hasDate && hasAdditionalHeader;
  }

  private parseDate(
    raw: string | null
  ): Date | null {

    if (!raw) {
      return null;
    }

    // Only parse timestamps with explicit timezone information.

    const value = raw.replace(
      /India Standard Time/gi,
      "+0530"
    );

    const hasTimezone =
      /(?:Z|[+-]\d{2}:?\d{2}|\bUTC|\bGMT)\s*$/i
        .test(value);

    if (!hasTimezone) {
      return null;
    }

    const timestamp = Date.parse(value);

    if (!Number.isFinite(timestamp)) {
      return null;
    }

    return new Date(timestamp);
  }

  extractThread(
    email: EmailThreadInput
  ): ThreadSegmentInput[] {

    const body = email.bodyText;

    if (!body.trim()) {
      throw new Error(
        "Email plain-text body is unavailable"
      );
    }

    const sourceSha256 = createHash("sha256")
      .update(body, "utf8")
      .digest("hex");

    // Preserve original newline characters and offsets.

    const lines =
      body.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)
        ?.filter((line) => line.length > 0) ?? [];

    const segments: ThreadSegmentInput[] = [];

    let buffer: string[] = [];

    let offset = 0;
    let segmentStart = 0;

    let type: ThreadSegmentInput["type"] =
      "CURRENT_MESSAGE";

    let sawPrefixedQuote = false;

    let quoteDepth = 0;

    // Save the accumulated message.

    const flush = () => {

      if (buffer.length === 0) {
        return;
      }

      const rawText = buffer.join("");

      const headerLines = buffer
        .slice(0, 12)
        .map((line) => this.stripQuote(line));

      const findHeader = (
        pattern: RegExp
      ): string | null => {

        for (const line of headerLines) {

          const match = line.match(pattern);

          if (match?.[1]) {
            return match[1].trim();
          }
        }

        return null;
      };

      let sender: string | null = null;
      let recipients: string | null = null;
      let subject: string | null = null;

      let dateRaw: string | null = null;
      let sentAt: Date | null = null;

      let attributionRaw: string | null = null;

      const reasons: string[] = [];

      if (type === "CURRENT_MESSAGE") {

        sender = email.sender;
        subject = email.subject;
        sentAt = email.sentAt;

      } else if (type === "QUOTED_MESSAGE") {

        sender = findHeader(
          /^From\s*:\s*(.+)$/i
        );

        recipients = findHeader(
          /^To\s*:\s*(.+)$/i
        );

        subject = findHeader(
          /^Subject\s*:\s*(.+)$/i
        );

        dateRaw = findHeader(
          /^(?:Sent|Date)\s*:\s*(.+)$/i
        );

        attributionRaw =
          headerLines.find(
            (line) => /^On\s+.+\s+wrote:$/i
              .test(line)
          ) ?? null;

        sentAt = this.parseDate(dateRaw);

        reasons.push(
          "Quoted message attribution requires verification"
        );

      } else {

        reasons.push(
          "Message ownership could not be established"
        );
      }

      if (!sentAt) {
        reasons.push(
          "Message timestamp unresolved"
        );
      }

      if (!sender) {
        reasons.push(
          "Message sender unresolved"
        );
      }

      segments.push({
        emailId: email.id,

        ordinal: segments.length + 1,

        revision: THREAD_REVISION,

        type,

        sender,
        recipients,
        subject,

        dateRaw,
        sentAt,
        attributionRaw,

        rawText,

        sourceStart: segmentStart,

        sourceEnd:
          segmentStart + rawText.length,

        sourceSha256,

        needsReview: reasons.length > 0,

        reviewReasons: reasons,
      });

      buffer = [];
    };

    // Inspect the original email line by line.

    for (let index = 0; index < lines.length; index++) {

      const line = lines[index]!;

      const separator = this.isSeparator(line);

      const headerBlock = this.isHeaderBlock(
        lines,
        index
      );

      const prefix = line.match(
        /^\s*(?:>\s*)+/
      );

      const depth =
        prefix?.[0].match(/>/g)?.length ?? 0;

      const isBlank =
        this.stripQuote(line).length === 0;

      let nextType:any = type;
      let boundary = false;

      const onlySeparators =
        buffer.every(
          (item) =>
            !this.stripQuote(item) ||
            this.isSeparator(item)
        );

      if (separator) {

        nextType = "QUOTED_MESSAGE";
        boundary = true;

      } else if (headerBlock) {

        nextType = "QUOTED_MESSAGE";

        boundary = !(
          type === "QUOTED_MESSAGE" &&
          onlySeparators
        );

      } else if (depth > 0) {

        nextType = "QUOTED_MESSAGE";

        boundary =
          type !== "QUOTED_MESSAGE" ||

          (
            sawPrefixedQuote &&
            depth !== quoteDepth
          );

      } else if (
        sawPrefixedQuote &&
        !isBlank
      ) {

        nextType = "UNATTRIBUTED";
        boundary = true;
      }

      if (boundary) {

        flush();

        segmentStart = offset;

        type = nextType;

        sawPrefixedQuote = false;
        quoteDepth = 0;
      }

      if (depth > 0) {

        sawPrefixedQuote = true;
        quoteDepth = depth;
      }

      buffer.push(line);

      offset += line.length;
    }

    flush();

    // Ensure no original email content was lost.

    const reconstructed = segments
      .map((segment) => segment.rawText)
      .join("");

    if (reconstructed !== body) {
      throw new Error(
        "Email thread reconstruction failed"
      );
    }

    return segments;
  }
}