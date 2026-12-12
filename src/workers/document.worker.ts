import {
  boss,
  DOCUMENT_QUEUE,
  FAILED_QUEUE,
  initializeQueue,
} from "../config/queue";

import { prisma, connectDB } from "../config/database";
import { initializeStorage } from "../config/storage";

import { MalwareService } from "../services/malware.service";
import { MimeService } from "../services/mime.service";
import { AttachmentScanService } from "../services/attachment-scan.service";
import { S3Service } from "../services/s3.service";
import { EmailStorageService } from "../services/email-storage.service";
import { DocumentProcessingService } from "../services/document-processing.service";

import { ScanRepository } from "../repositories/scan.repository";
import { AttachmentRepository } from "../repositories/attachment.repository";

interface DocumentJobData {
  emailId: string;
}

const malwareService = new MalwareService();

const scanRepository = new ScanRepository();

const attachmentRepository = new AttachmentRepository();

const mimeService = new MimeService(
  attachmentRepository
);

const attachmentScanService = new AttachmentScanService(
  malwareService,
  scanRepository,
  attachmentRepository
);

const s3Service = new S3Service();

const emailStorageService = new EmailStorageService(
  s3Service
);

const documentProcessingService =
  new DocumentProcessingService(
    malwareService,
    scanRepository,
    mimeService,
    attachmentScanService,
    emailStorageService
  );

const startWorker = async () => {
  await connectDB();

  initializeStorage();

  await initializeQueue();

  // Process uploaded emails
  await boss.work<DocumentJobData>(
    DOCUMENT_QUEUE,
    {
      batchSize: 1,
    },
    async ([job]) => {
      if (!job) return;

      console.log("Processing job:", job.id);

      const result =
        await documentProcessingService.processEmail(
          job.data.emailId,
          job.id
        );

      console.log("Processing result:", result);
    }
  );

  // Handle jobs that permanently fail
  await boss.work<DocumentJobData>(
    FAILED_QUEUE,
    async ([job]) => {
      if (!job) return;

      await prisma.processingJob.updateMany({
        where: {
          emailId: job.data.emailId,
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
          error: "Background job failed or expired",
        },
      });
    }
  );

  console.log("Document worker is running");
};

startWorker().catch((error) => {
  console.error("Worker startup failed:", error);
  process.exit(1);
});