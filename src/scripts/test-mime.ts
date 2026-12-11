import { prisma } from "../config/database";
import { MimeService } from "../services/mime.service";
import { AttachmentRepository } from "../repositories/attachment.repository";

const testMime = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const attachmentRepository =
    new AttachmentRepository();

  const mimeService = new MimeService(
    attachmentRepository
  );

  const result = await mimeService.parseEmail(emailId);

  console.log("Email ID:", result.emailId);
  console.log("Subject:", result.subject);
  console.log("Attachments:", result.attachmentCount);

  for (const attachment of result.attachments) {
    console.log({
      attachmentId: attachment.id,
      filename: attachment.filename,
      mediaType: attachment.mediaType,
      sha256: attachment.file.sha256,
      byteLength: attachment.file.byteLength,
      localKey: attachment.file.localKey,
    });
  }
};

testMime()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });