import path from "node:path";
import { prisma } from "../config/database";
import { QUARANTINE_DIR } from "../config/storage";
import { calculateSHA256 } from "../utils/hash";
import { MalwareService } from "./malware.service";
import { ScanRepository } from "../repositories/scan.repository";
import { AttachmentRepository } from "../repositories/attachment.repository";

export class AttachmentScanService {
  constructor(
    private readonly malwareService: MalwareService,
    private readonly scanRepository: ScanRepository,
    private readonly attachmentRepository: AttachmentRepository
  ) {}

  async scanAttachments(
    emailId: string,
    alreadyClaimed = false
  ) {
    // 1. Retrieve email and original file
    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: { file: true },
    });

    // 2. Claim the processing job if not already claimed
    if (!alreadyClaimed) {
      const claimed = await prisma.processingJob.updateMany({
        where: {
          emailId,
          status: {
            in: ["QUARANTINED", "SCAN_FAILED"],
          },
        },
        data: {
          status: "SCANNING",
          error: null,
        },
      });

      if (claimed.count !== 1) {
        throw new Error("Job is not available for scanning");
      }
    } else {
      // Background worker has already claimed the job
      const job = await prisma.processingJob.findUniqueOrThrow({
        where: { emailId },
      });

      if (job.status !== "SCANNING") {
        throw new Error("Job has not been claimed");
      }
    }

    try {
      // 3. Verify the original EML scan receipt
      const receipts =
        await this.scanRepository.getReceipts(email.fileId);

      const originalReceipt = receipts[0];

      if (
        !originalReceipt ||
        originalReceipt.outcome !== "CLEAN" ||
        originalReceipt.scannedHash !== email.file.sha256
      ) {
        throw new Error(
          "Original email has not passed scanning"
        );
      }

      if (!/^[a-f0-9]{64}$/.test(email.file.sha256)) {
        throw new Error("Invalid email hash");
      }

      const originalKey =
        `emails/${email.file.sha256}.eml`;

      if (email.file.localKey !== originalKey) {
        throw new Error("Invalid email storage key");
      }

      const originalPath = path.join(
        QUARANTINE_DIR,
        originalKey
      );

      if (
        (await calculateSHA256(originalPath)) !==
        email.file.sha256
      ) {
        throw new Error(
          "Original email integrity mismatch"
        );
      }

      // 4. Retrieve extracted attachments
      const attachments =
        await this.attachmentRepository.getAttachments(emailId);

      if (attachments.length === 0) {
        throw new Error("No extracted attachments found");
      }

      let scannedAttachments = 0;

      // 5. Scan every attachment
      for (const attachment of attachments) {
        const { file } = attachment;

        if (!/^[a-f0-9]{64}$/.test(file.sha256)) {
          throw new Error("Invalid attachment hash");
        }

        const expectedKey =
          `attachments/${file.sha256}.bin`;

        if (file.localKey !== expectedKey) {
          throw new Error(
            "Invalid attachment storage key"
          );
        }

        const filePath = path.join(
          QUARANTINE_DIR,
          expectedKey
        );

        console.log("Scanning:", attachment.filename);

        const existing = (await this.scanRepository.getReceipts(file.id))[0];
        const receipt = existing?.outcome === "CLEAN" && existing.scannedHash === file.sha256 &&
          await calculateSHA256(filePath) === file.sha256 ? existing :
          await this.scanRepository.createReceipt(file.id, await this.malwareService.scan(filePath, file.sha256));

        scannedAttachments++;

        console.log("Scan result:", receipt.outcome);

        // 7. Block infected or failed attachments
        if (
          receipt.outcome !== "CLEAN" ||
          receipt.scannedHash !== file.sha256
        ) {
          const status =
            receipt.outcome === "INFECTED"
              ? "INFECTED"
              : "SCAN_FAILED";

          await prisma.processingJob.update({
            where: { emailId },
            data: {
              status,
              error: `Attachment scan blocked: ${receipt.outcome}`,
            },
          });

          return {
            emailId,
            status,
            scannedAttachments,
            totalAttachments: attachments.length,
          };
        }
      }

      // 8. All extracted attachments passed scanning
      const job = await prisma.processingJob.update({
        where: { emailId },
        data: {
          status: "SCANNED_CLEAN",
          error: null,
        },
      });

      return {
        emailId,
        status: job.status,
        scannedAttachments,
        totalAttachments: attachments.length,
      };

    } catch (error) {
      await prisma.processingJob.updateMany({
        where: {
          emailId,
          status: "SCANNING",
        },
        data: {
          status: "SCAN_FAILED",
          error: "Attachment scanning failed",
        },
      });

      throw error;
    }
  }
}
