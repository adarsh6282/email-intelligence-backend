import {
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";

import { originalObjectKey, s3, S3_BUCKET } from "../config/s3";

const testS3Connection = async () => {
  const key = originalObjectKey("connection-test.txt");

  const content = "Email Intelligence S3 connection successful";

  // Upload test file
  const upload = await s3.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      Body: content,
      ContentType: "text/plain",
      ServerSideEncryption: "AES256",
    })
  );

  console.log("File uploaded successfully");
  console.log("Version ID:", upload.VersionId);

  // Retrieve test file
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: S3_BUCKET,
      Key: key,
      VersionId: upload.VersionId,
    })
  );

  const downloadedContent =
    await response.Body?.transformToString();

  if (downloadedContent !== content) {
    throw new Error("Content verification failed");
  }

  console.log("File retrieved successfully");
  console.log("Content:", downloadedContent);
  console.log("S3 connection verified successfully");
};

testS3Connection().catch((error) => {
  console.error("S3 connection failed:", error);
  process.exitCode = 1;
});
