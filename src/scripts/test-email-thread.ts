import { prisma } from "../config/database";

import {
  EmailThreadService,
} from "../services/email-thread.service";

import {
  EmailThreadRepository,
} from "../repositories/email-thread.repository";

const testEmailThread = async () => {

  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const email =
    await prisma.email.findUniqueOrThrow({
      where: {
        id: emailId,
      },
    });

    const bodyText = email.bodyText;

if (!bodyText || !bodyText.trim()) {
  throw new Error("Email plain-text body is unavailable");
}

  const threadService =
    new EmailThreadService();

  const threadRepository =
    new EmailThreadRepository();

  const segments =
  threadService.extractThread({
    id: email.id,

    sender: email.sender,
    subject: email.subject,
    sentAt: email.sentAt,

    bodyText,
  });

  const result =
    await threadRepository.saveSegments(
      emailId,
      segments
    );

  console.log("Thread extraction:", result);

  console.table(
    segments.map((segment) => ({
      ordinal: segment.ordinal,

      type: segment.type,

      sender: segment.sender,

      dateRaw: segment.dateRaw,

      sentAt:
        segment.sentAt?.toISOString() ?? null,

      characters: segment.rawText.length,

      needsReview: segment.needsReview,
    }))
  );
};

testEmailThread()
  .catch((error) => {
    console.error(error);

    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });