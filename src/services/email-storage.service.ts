import path from "node:path";
import { lstat } from "node:fs/promises";

import { prisma } from "../config/database";
import { QUARANTINE_DIR } from "../config/storage";
import { originalObjectKey } from "../config/s3";
import { S3Service } from "./s3.service";

export class EmailStorageService {
  constructor(
    private readonly s3Service: S3Service
  ) {}

  async storeEmail(emailId: string) {
    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },

      include: {
        file: true,
        attachments: {
          include: {
            file: true,
          },
        },
      },
    });

    if (email.attachments.length === 0) {
      throw new Error("No attachments found");
    }

    // Original EML and decoded attachments
    const files = [
      ...new Map(
        [
          email.file,
          ...email.attachments.map((a) => a.file),
        ].map((file) => [file.id, file] as const)
      ).values(),
    ];

    // Claim processing job
    const claimed = await prisma.processingJob.updateMany({
      where: {
        emailId,
        OR: [
          { status: "SCANNED_CLEAN" },
          {
            status: "FAILED",
            error: "S3 transfer failed",
          },
        ],
      },
      data: {
        status: "UPLOADING_TO_S3",
        error: null,
      },
    });

    if (claimed.count !== 1) {
      throw new Error("Email is not eligible for S3 upload");
    }

    try {
      // Verify all scan receipts before uploading anything
      for (const file of files) {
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
          throw new Error("File has not passed malware scanning");
        }

        const expectedKey =
          file.id === email.fileId
            ? `emails/${file.sha256}.eml`
            : `attachments/${file.sha256}.bin`;

        if (
          !/^[a-f0-9]{64}$/.test(file.sha256) ||
          file.localKey !== expectedKey
        ) {
          throw new Error("Invalid storage key");
        }

        const stats = await lstat(
          path.join(QUARANTINE_DIR, file.localKey)
        );

        if (!stats.isFile() || stats.size !== file.byteLength) {
          throw new Error("Invalid local file");
        }
      }

      const uploadedFiles:any = [];

      // Upload files
      for (const file of files) {
        const filePath = path.join(
          QUARANTINE_DIR,
          file.localKey
        );

        const key = originalObjectKey(file.localKey);

        console.log("Uploading:", key);

        const result = await this.s3Service.uploadFile(
          filePath,
          key,
          file.sha256,
          file.byteLength,
          file.id === email.fileId
            ? "message/rfc822"
            : "application/octet-stream"
        );

        uploadedFiles.push({
          fileId: file.id,
          ...result,
        });

        console.log("Verified:", key);
      }

      // Update database
      await prisma.$transaction(async (tx) => {
        for (const file of uploadedFiles) {
          await tx.storedFile.update({
            where: {
              id: file.fileId,
            },
            data: {
              s3Bucket: file.bucket,
              s3Key: file.key,
              s3Version: file.versionId,
            },
          });
        }
      });

      // Verify committed records
      for (const file of uploadedFiles) {
        const record = await prisma.storedFile.findUniqueOrThrow({
          where: { id: file.fileId },
        });

        if (
          record.s3Bucket !== file.bucket ||
          record.s3Key !== file.key ||
          record.s3Version !== file.versionId
        ) {
          throw new Error("Database verification failed");
        }
      }

      const job = await prisma.processingJob.updateMany({
        where: {
          emailId,
          status: "UPLOADING_TO_S3",
        },
        data: {
          status: "STORED",
        },
      });

      if (job.count !== 1) {
        throw new Error("Job status update failed");
      }

      return {
        emailId,
        status: "STORED",
        uploadedFiles,
      };

    } catch (error) {
      await prisma.processingJob.updateMany({
        where: {
          emailId,
          status: "UPLOADING_TO_S3",
        },
        data: {
          status: "FAILED",
          error: "S3 transfer failed",
        },
      });

      throw error;
    }
  }
}
