import { MailParser } from "mailparser";
import type {
  AttachmentStream,
  MessageText,
  Headers,
  HeaderLines,
  AddressObject,
} from "mailparser";

import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { prisma } from "../config/database";
import {
  QUARANTINE_DIR,
  ATTACHMENTS_DIR,
} from "../config/storage";

import { calculateSHA256 } from "../utils/hash";

import {
  AttachmentRepository,
  AttachmentData,
} from "../repositories/attachment.repository";

export class MimeService {
  constructor(
    private readonly attachmentRepository: AttachmentRepository
  ) {}

  async parseEmail(emailId: string) {
    // 1. Retrieve original email
    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: { file: true },
    });

    // 2. Verify the latest malware scan
    const receipt = await prisma.scanReceipt.findFirst({
      where: {
        fileId: email.fileId,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    if (
      !receipt ||
      receipt.outcome !== "CLEAN" ||
      receipt.scannedHash !== email.file.sha256
    ) {
      throw new Error("Email has not passed malware scanning");
    }

    // 3. Get the quarantined EML file
    const expectedKey = `emails/${email.file.sha256}.eml`;

    if (email.file.localKey !== expectedKey) {
      throw new Error("Invalid email storage key");
    }

    const filePath = path.join(
      QUARANTINE_DIR,
      expectedKey
    );

    const stats = await fs.lstat(filePath);

    if (!stats.isFile() || stats.size !== email.file.byteLength) {
      throw new Error("Invalid stored email");
    }

    const actualHash = await calculateSHA256(filePath);

    if (actualHash !== email.file.sha256) {
      throw new Error("Email integrity verification failed");
    }

    // 4. Prepare streaming parser
    const parser = new MailParser({
      skipImageLinks: true,
      skipTextToHtml: true,
      skipHtmlToText: true,
      skipTextLinks: true,
      checksumAlgo: "sha256",
    });

    let headers: Headers = new Map();
    let rawHeaders: HeaderLines = [];

    let bodyText: string | null = null;
    let bodyHtml: string | null = null;

    const attachments: AttachmentData[] = [];

    parser.on("headers", (data) => {
      headers = data;
    });

    parser.on("headerLines", (data) => {
      rawHeaders = data;
    });

    const source = createReadStream(filePath);

    source.on("error", (error) => {
      parser.destroy(error);
    });

    source.pipe(parser);

    try {
      // 5. Process each MIME part
      for await (const part of parser) {
        const data = part as AttachmentStream | MessageText;

        if (data.type === "attachment") {
          try {
            if (attachments.length >= 50) {
              throw new Error("Attachment count limit exceeded");
            }

            const attachment = await this.saveAttachment(
              data,
              attachments.length + 1
            );

            attachments.push(attachment);
          } finally {
            data.release?.();
          }
        }

        if (data.type === "text") {
          bodyText = data.text ?? null;

          bodyHtml =
            typeof data.html === "string"
              ? data.html
              : null;
        }
      }
    } finally {
      source.destroy();
      parser.destroy();
    }

    // 6. Recheck original email integrity
    if (
      (await calculateSHA256(filePath)) !== email.file.sha256
    ) {
      throw new Error("Email changed during MIME parsing");
    }

    // 7. Extract header values
    const getHeader = (name: string): string | null => {
      const value = headers.get(name);

      if (typeof value === "string") {
        return value;
      }

      if (Array.isArray(value)) {
        return value.join(" ");
      }

      return null;
    };

    const getAddress = (name: string): string | null => {
      const value = headers.get(name) as
        | AddressObject
        | AddressObject[]
        | undefined;

      if (!value) return null;

      if (Array.isArray(value)) {
        return value.map((address) => address.text).join(", ");
      }

      return value.text ?? null;
    };

    const date = headers.get("date");

    // 8. Persist metadata
    await this.attachmentRepository.saveParsedEmail(
      emailId,
      {
        subject: getHeader("subject"),
        sender: getAddress("from"),
        recipients: getAddress("to"),
        cc: getAddress("cc"),
        bcc: getAddress("bcc"),
        messageId: getHeader("message-id"),
        inReplyTo: getHeader("in-reply-to"),
        references: getHeader("references"),
        sentAt:
          date instanceof Date && !isNaN(date.getTime())
            ? date
            : null,
        bodyText,
        bodyHtml,
        rawHeaders: rawHeaders.map((header) => ({
            key: header.key,
            line: header.line,
        })),
      },
      attachments
    );

    // 9. Read committed attachment records
    const persisted =
      await this.attachmentRepository.getAttachments(emailId);

    if (persisted.length !== attachments.length) {
      throw new Error("Attachment persistence count mismatch");
    }

    return {
      emailId,
      subject: getHeader("subject"),
      attachmentCount: persisted.length,
      attachments: persisted,
    };
  }

  private async saveAttachment(
    attachment: AttachmentStream,
    index: number
  ): Promise<AttachmentData> {
    const temporaryPath = path.join(
      ATTACHMENTS_DIR,
      `${randomUUID()}.tmp`
    );

    let byteLength = 0;

    const maxBytes = 100 * 1024 * 1024;

    // Enforce a decoded attachment size limit
    const sizeLimiter = new Transform({
      transform(chunk, _encoding, callback) {
        byteLength += chunk.length;

        if (byteLength > maxBytes) {
          callback(
            new Error("Attachment size limit exceeded")
          );
          return;
        }

        callback(null, chunk);
      },
    });

    // Decode attachment directly to disk
    await pipeline(
      attachment.content,
      sizeLimiter,
      createWriteStream(temporaryPath, {
        flags: "wx",
      })
    );

    if (byteLength === 0) {
      throw new Error("Empty attachment");
    }

    // Generate attachment hash
    const sha256 = await calculateSHA256(temporaryPath);

    const storedFilename = `${sha256}.bin`;

    const finalPath = path.join(
      ATTACHMENTS_DIR,
      storedFilename
    );

    // Preserve bytes without overwriting existing files
    try {
      await fs.link(temporaryPath, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }

    // Verify preserved attachment
    const stats = await fs.lstat(finalPath);

    if (
      !stats.isFile() ||
      stats.size !== byteLength ||
      (await calculateSHA256(finalPath)) !== sha256
    ) {
      throw new Error("Attachment verification failed");
    }

    await fs.unlink(temporaryPath);

    return {
      mimePart: attachment.partId || `attachment-${index}`,
      filename: attachment.filename ?? null,
      mediaType: attachment.contentType,
      sha256,
      byteLength,
      localKey: `attachments/${storedFilename}`,
    };
  }
}