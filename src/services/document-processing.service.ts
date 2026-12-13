import path from "node:path";

import { prisma } from "../config/database";
import { QUARANTINE_DIR } from "../config/storage";

import { MalwareService } from "./malware.service";
import { MimeService } from "./mime.service";
import { AttachmentScanService } from "./attachment-scan.service";
import { EmailStorageService } from "./email-storage.service";
import { ScanRepository } from "../repositories/scan.repository";
import { calculateSHA256 } from "../utils/hash";

export const preparationStates = ["STORED", "EXTRACTING", "CLEANING", "VALIDATING", "CHUNKING", "EMBEDDING", "INDEXING", "READY"] as const;

export class DocumentProcessingService {
  constructor(
    private readonly malwareService: MalwareService,
    private readonly scanRepository: ScanRepository,
    private readonly mimeService: MimeService,
    private readonly attachmentScanService: AttachmentScanService,
    private readonly emailStorageService: EmailStorageService
  ) {}

  async processEmail(emailId: string, queueJobId: string) {
    const email = await prisma.email.findUniqueOrThrow({
      where: { id: emailId },
      include: {
        file: true,
        job: true,
      },
    });

    if (email.job?.queueJobId !== queueJobId) {
      throw new Error("Queue job identity mismatch");
    }

    if (preparationStates.some(status => status === email.job!.status) ||
        email.job.status === "INFECTED" || email.job.status === "SCAN_FAILED") return { status: email.job.status };
    if (email.job.status === "SCANNED_CLEAN" || email.job.status === "UPLOADING_TO_S3" ||
        email.job.status === "FAILED" && email.job.error === "S3 transfer failed") {
      if (process.env.ALLOW_S3_UPLOAD !== "true") return { status: email.job.status };
      if (email.job.status === "UPLOADING_TO_S3") {
        // Automated calls hold the per-email pipeline lease.
        await prisma.processingJob.updateMany({ where: { emailId, queueJobId, status: "UPLOADING_TO_S3" }, data: { status: "SCANNED_CLEAN" } });
      }
      return this.emailStorageService.storeEmail(emailId);
    }

    const claimed = await prisma.processingJob.updateMany({
      where: {
        emailId,
        queueJobId,
        OR: [{ status: { in: ["QUEUED", "SCANNING"] } }, { status: "FAILED", error: "Document processing failed" }],
      },
      data: {
        status: "SCANNING",
        error: null,
      },
    });

    if (claimed.count !== 1) {
      throw new Error("Job is not available for processing");
    }

    try {
      // Step 1: Scan original email
      console.log("Scanning original EML");

      const expectedKey =
        `emails/${email.file.sha256}.eml`;

      if (
        !/^[a-f0-9]{64}$/.test(email.file.sha256) ||
        email.file.localKey !== expectedKey
      ) {
        throw new Error("Invalid email storage key");
      }

      const emailPath = path.join(
        QUARANTINE_DIR,
        expectedKey
      );

      const existing = (await this.scanRepository.getReceipts(email.fileId))[0];
      const receipt = existing?.outcome === "CLEAN" && existing.scannedHash === email.file.sha256 &&
        await calculateSHA256(emailPath) === email.file.sha256 ? existing :
        await this.scanRepository.createReceipt(email.fileId, await this.malwareService.scan(emailPath, email.file.sha256));

      // Block unsafe files
      if (
        receipt.outcome !== "CLEAN" ||
        receipt.scannedHash !== email.file.sha256
      ) {
        const status =
          receipt.outcome === "INFECTED"
            ? "INFECTED"
            : "SCAN_FAILED";

        await prisma.processingJob.update({
          where: { emailId },
          data: {
            status,
            error: `Original EML scan: ${receipt.outcome}`,
          },
        });

        return { status };
      }

      // Step 2: MIME parsing
      console.log("Parsing MIME");

      await this.mimeService.parseEmail(emailId);

      // Step 3: Scan decoded attachments
      console.log("Scanning attachments");

      const attachmentResult =
        await this.attachmentScanService.scanAttachments(
          emailId,
          true
        );

      if (attachmentResult.status !== "SCANNED_CLEAN") {
        return attachmentResult;
      }

      // Only permit authorized cloud storage
      if (process.env.ALLOW_S3_UPLOAD !== "true") {
        return { status: "SCANNED_CLEAN" };
      }

      // Step 4: Upload to AWS S3
      console.log("Uploading verified files to S3");

      const storageResult =
        await this.emailStorageService.storeEmail(emailId);

      console.log("Email storage completed");

      return storageResult;

    } catch (error) {
      await prisma.processingJob.updateMany({
        where: {
          emailId,
          queueJobId,
          status: {
            in: [
              "QUEUED",
              "SCANNING",
              "SCANNED_CLEAN",
              "UPLOADING_TO_S3",
            ],
          },
        },
        data: {
          status: "FAILED",
          error: "Document processing failed",
        },
      });

      throw error;
    }
  }
}
