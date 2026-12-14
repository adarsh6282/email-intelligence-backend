import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { open } from "node:fs/promises";
import { GetObjectCommand } from "@aws-sdk/client-s3";

import { prisma } from "../config/database";
import { originalObjectKey, s3, S3_BUCKET } from "../config/s3";

export class PdfSourceService {
  async getPdf(emailId: string, localSource?: string) {
    // 1. Retrieve email and attachments
    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: {
        job: true,
        attachments: {
          include: {
            file: true,
          },
        },
      },
    });

    if (!email.job || !["STORED", "EXTRACTING", "CLEANING", "VALIDATING", "CHUNKING", "EMBEDDING", "INDEXING", "READY"].includes(email.job.status)) {
      throw new Error("Email storage is not complete");
    }

    // 2. Identify PDF attachment candidates
    const pdfAttachments = email.attachments.filter(
      (attachment) =>
        attachment.mediaType === "application/pdf" ||
        attachment.filename?.toLowerCase().endsWith(".pdf")
    );

    if (pdfAttachments.length !== 1) {
      throw new Error("Expected exactly one PDF attachment");
    }

    const attachment = pdfAttachments[0]!;
    const file = attachment.file;

    // 3. Verify S3 reference
    if (
      !file.s3Bucket ||
      !file.s3Key ||
      !file.s3Version ||
      file.s3Version === "null"
    ) {
      throw new Error("S3 file reference is missing");
    }

    if (
      file.s3Bucket !== S3_BUCKET ||
      file.s3Key !== originalObjectKey(`attachments/${file.sha256}.bin`)
    ) {
      throw new Error("Invalid S3 reference");
    }

    // 4. Verify malware scan receipt
    const receipt = await prisma.scanReceipt.findFirst({
      where: {
        fileId: file.id,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    if (
      !receipt ||
      receipt.outcome !== "CLEAN" ||
      receipt.scannedHash !== file.sha256
    ) {
      throw new Error("PDF has not passed malware scanning");
    }

    // 5. Enforce size limit
    if (
      file.byteLength <= 0 ||
      file.byteLength > 100 * 1024 * 1024
    ) {
      throw new Error("Invalid PDF size");
    }

    if (localSource) {
      const handle = await open(localSource, "r");
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== file.byteLength) throw new Error("Local PDF size mismatch");
        const bytes = new Uint8Array(file.byteLength);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw new Error("Local PDF ended early");
          offset += bytesRead;
        }
        if ((await handle.stat()).size !== file.byteLength ||
            createHash("sha256").update(bytes).digest("hex") !== file.sha256 ||
            Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") {
          throw new Error("Local PDF integrity verification failed");
        }
        return { attachmentId: attachment.id, filename: attachment.filename, sha256: file.sha256, bytes };
      } finally {
        await handle.close();
      }
    }

    // 6. Download exact S3 version
    const response = await s3.send(
      new GetObjectCommand({
        Bucket: file.s3Bucket,
        Key: file.s3Key,
        VersionId: file.s3Version,
      })
    );

    if (!(response.Body instanceof Readable)) {
      throw new Error("PDF download failed");
    }

    const hash = createHash("sha256");
    const bytes = new Uint8Array(file.byteLength);

    let downloadedSize = 0;

    try {
      if (response.VersionId !== file.s3Version) {
        throw new Error("S3 version mismatch");
      }

      for await (const chunk of response.Body) {
        const buffer = Buffer.from(chunk);

        if (
          downloadedSize + buffer.length >
          file.byteLength
        ) {
          throw new Error("Downloaded file exceeds expected size");
        }

        bytes.set(buffer, downloadedSize);

        hash.update(buffer);
        downloadedSize += buffer.length;
      }
    } finally {
      response.Body.destroy();
    }

    // 7. Verify downloaded bytes
    const downloadedHash = hash.digest("hex");

    if (
      downloadedHash !== file.sha256 ||
      downloadedSize !== file.byteLength
    ) {
      throw new Error("PDF integrity verification failed");
    }

    // 8. Check PDF file signature
    const header = Buffer.from(
      bytes.subarray(0, 5)
    ).toString("ascii");

    if (header !== "%PDF-") {
      throw new Error("Invalid PDF signature");
    }

    return {
      attachmentId: attachment.id,
      filename: attachment.filename,
      sha256: downloadedHash,
      byteLength: downloadedSize,
      bytes,
    };
  }
}
