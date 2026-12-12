import { createHash } from "node:crypto";

import { prisma } from "../config/database";

import {
  THREAD_REVISION,
} from "../services/email-thread.service";

import type {
  ThreadSegmentInput,
} from "../types/email-thread.types";

export class EmailThreadRepository {

  async saveSegments(
    emailId: string,
    segments: ThreadSegmentInput[]
  ) {

    if (segments.length === 0) {
      throw new Error("No thread segments");
    }

    await prisma.$transaction(async (tx) => {

      const email =
        await tx.email.findUniqueOrThrow({
          where: {
            id: emailId,
          },
        });

      const bodyText = email.bodyText;

    if (!bodyText || !bodyText.trim()) {
    throw new Error("Email plain-text body is unavailable");
    }

      const sourceHash = createHash("sha256")
  .update(bodyText, "utf8")
  .digest("hex");

      let expectedStart = 0;

      for (const segment of segments) {

        if (
          segment.emailId !== emailId ||

          segment.sourceSha256 !== sourceHash ||

          segment.revision !== THREAD_REVISION ||

          segment.sourceStart !== expectedStart ||

          bodyText.slice(
            segment.sourceStart,
            segment.sourceEnd
            ) !== segment.rawText
        ) {
          throw new Error(
            "Thread segment integrity failed"
          );
        }

        expectedStart = segment.sourceEnd;
      }

      if (expectedStart !== bodyText.length) {
        throw new Error("Incomplete email body coverage");
    }

      await tx.emailThreadSegment.createMany({
        data: segments,

        skipDuplicates: true,
      });

      const stored =
        await tx.emailThreadSegment.findMany({
          where: {
            emailId,
            revision: THREAD_REVISION,
          },

          orderBy: {
            ordinal: "asc",
          },
        });

      this.verify(segments, stored);
    });

    // Verify committed data.

    const committed =
      await prisma.emailThreadSegment.findMany({
        where: {
          emailId,
          revision: THREAD_REVISION,
        },

        orderBy: {
          ordinal: "asc",
        },
      });

    this.verify(segments, committed);

    return {
      totalSegments: committed.length,

      currentMessages: committed.filter(
        (segment) =>
          segment.type === "CURRENT_MESSAGE"
      ).length,

      quotedMessages: committed.filter(
        (segment) =>
          segment.type === "QUOTED_MESSAGE"
      ).length,

      needsReview: committed.filter(
        (segment) => segment.needsReview
      ).length,
    };
  }

  private verify(
    expected: ThreadSegmentInput[],
    actual: ThreadSegmentInput[]
  ) {

    if (expected.length !== actual.length) {
      throw new Error(
        "Thread segment count mismatch"
      );
    }

    for (let i = 0; i < expected.length; i++) {

      const source = expected[i]!;
      const stored = actual[i]!;

      const keys = Object.keys(source) as
        (keyof ThreadSegmentInput)[];

      for (const key of keys) {

        if (
          JSON.stringify(source[key]) !==
          JSON.stringify(stored[key])
        ) {
          throw new Error(
            `Thread segment mismatch: ${key}`
          );
        }
      }
    }
  }
}