import path from "node:path";
import { prisma } from "../config/database";
import { QUARANTINE_DIR } from "../config/storage";
import { MalwareService } from "../services/malware.service";
import { ScanRepository } from "../repositories/scan.repository";

const testScan = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const email = await prisma.email.findUniqueOrThrow({
    where: {
      id: emailId,
    },
    include: {
      file: true,
    },
  });

  const expectedKey = `emails/${email.file.sha256}.eml`;

  if (email.file.localKey !== expectedKey) {
    throw new Error("Invalid storage key");
  }

  const filePath = path.join(
    QUARANTINE_DIR,
    expectedKey
  );

  const malwareService = new MalwareService();
  const scanRepository = new ScanRepository();

  const result = await malwareService.scan(
    filePath,
    email.file.sha256
  );

  const receipt = await scanRepository.createReceipt(
    email.file.id,
    result
  );

  console.log("Scan outcome:", receipt.outcome);
  console.log("Scanner:", receipt.engine);
  console.log("Receipt ID:", receipt.id);
  console.log("Details:", receipt.detail);
};

testScan()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });