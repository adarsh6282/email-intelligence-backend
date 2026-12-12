import { prisma } from "../config/database";

import {
  ExtractionQualityService,
} from "../services/extraction-quality.service";

const testQuality = async () => {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID required");
  }

  const qualityService =
    new ExtractionQualityService();

  const result =
    await qualityService.assessDocument(emailId);

  console.log("Extraction quality report:");

  console.log(result);
};

testQuality()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });