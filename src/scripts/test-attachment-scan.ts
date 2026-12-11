import { prisma } from "../config/database";
import { MalwareService } from "../services/malware.service";
import { ScanRepository } from "../repositories/scan.repository";
import { AttachmentRepository } from "../repositories/attachment.repository";
import { AttachmentScanService } from "../services/attachment-scan.service";

const testAttachmentScan = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const malwareService = new MalwareService();

  const scanRepository = new ScanRepository();

  const attachmentRepository =
    new AttachmentRepository();

  const attachmentScanService =
    new AttachmentScanService(
      malwareService,
      scanRepository,
      attachmentRepository
    );

  const result =
    await attachmentScanService.scanAttachments(emailId);

  console.log("Final result:", result);

  if (result.status !== "SCANNED_CLEAN") {
    process.exitCode = 1;
  }
};

testAttachmentScan()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });