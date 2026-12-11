import { prisma } from "../config/database";
import { S3Service } from "../services/s3.service";
import { EmailStorageService } from "../services/email-storage.service";

const testS3 = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const s3Service = new S3Service();

  const emailStorageService =
    new EmailStorageService(s3Service);

  const result =
    await emailStorageService.storeEmail(emailId);

  console.log("Final result:", result);
};

testS3()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });