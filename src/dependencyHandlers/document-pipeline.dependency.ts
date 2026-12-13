import { AttachmentRepository } from "../repositories/attachment.repository";
import { ScanRepository } from "../repositories/scan.repository";
import { AttachmentScanService } from "../services/attachment-scan.service";
import { DocumentPipelineService } from "../services/document-pipeline.service";
import { DocumentProcessingService } from "../services/document-processing.service";
import { EmailStorageService } from "../services/email-storage.service";
import { MalwareService } from "../services/malware.service";
import { MimeService } from "../services/mime.service";
import { S3Service } from "../services/s3.service";

export function createDocumentPipeline() {
  const malware = new MalwareService();
  const scans = new ScanRepository();
  const attachments = new AttachmentRepository();
  return new DocumentPipelineService(new DocumentProcessingService(malware, scans,
    new MimeService(attachments), new AttachmentScanService(malware, scans, attachments),
    new EmailStorageService(new S3Service())));
}
