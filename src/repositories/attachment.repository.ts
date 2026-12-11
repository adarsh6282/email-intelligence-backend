import { prisma } from "../config/database";

export interface AttachmentData {
  mimePart: string;
  filename: string | null;
  mediaType: string;
  sha256: string;
  byteLength: number;
  localKey: string;
}

export interface EmailMetadata {
  subject: string | null;
  sender: string | null;
  recipients: string | null;
  cc: string | null;
  bcc: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  sentAt: Date | null;
  bodyText: string | null;
  bodyHtml: string | null;
  rawHeaders: { key: string; line: string }[];
}

export class AttachmentRepository {
  async saveParsedEmail(
    emailId: string,
    metadata: EmailMetadata,
    attachments: AttachmentData[]
  ) {
    return prisma.$transaction(async (tx) => {
      // Update email metadata
      await tx.email.update({
        where: { id: emailId },
        data: metadata,
      });

      // Store attachment records
      for (const attachment of attachments) {
        const storedFile = await tx.storedFile.upsert({
          where: {
            localKey: attachment.localKey,
          },
          update: {},
          create: {
            sha256: attachment.sha256,
            byteLength: attachment.byteLength,
            localKey: attachment.localKey,
          },
        });

        if (
          storedFile.sha256 !== attachment.sha256 ||
          storedFile.byteLength !== attachment.byteLength
        ) {
          throw new Error("Attachment integrity mismatch");
        }

        const record = await tx.attachment.upsert({
          where: {
            emailId_mimePart: {
              emailId,
              mimePart: attachment.mimePart,
            },
          },
          update: {},
          create: {
            emailId,
            fileId: storedFile.id,
            mimePart: attachment.mimePart,
            filename: attachment.filename,
            mediaType: attachment.mediaType,
          },
        });

        if (record.fileId !== storedFile.id) {
          throw new Error("Attachment identity mismatch");
        }
      }

      return emailId;
    });
  }

  async getAttachments(emailId: string) {
    return prisma.attachment.findMany({
      where: { emailId },
      include: {
        file: true,
      },
    });
  }
}