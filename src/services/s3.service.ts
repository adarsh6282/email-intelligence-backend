import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";

import {
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";

import { s3, S3_BUCKET } from "../config/s3";
import { calculateSHA256 } from "../utils/hash";

export class S3Service {
  async uploadFile(
    filePath: string,
    key: string,
    expectedHash: string,
    byteLength: number,
    contentType: string
  ) {
    // Verify local file
    const localHash = await calculateSHA256(filePath);

    if (localHash !== expectedHash) {
      throw new Error("Local file hash mismatch");
    }

    let versionId: string | undefined;

    // Upload to S3
    try {
      const response = await s3.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET,
          Key: key,
          Body: createReadStream(filePath),
          ContentLength: byteLength,
          ContentType: contentType,
          ServerSideEncryption: "AES256",

          ChecksumSHA256: Buffer.from(
            expectedHash,
            "hex"
          ).toString("base64"),

          IfNoneMatch: "*",
        })
      );

      versionId = response.VersionId;
    } catch (error) {
      const awsError = error as {
        $metadata?: { httpStatusCode?: number };
      };

      // Object already exists
      if (awsError.$metadata?.httpStatusCode !== 412) {
        throw error;
      }
    }

    // Retrieve and verify uploaded file
    const response = await s3.send(
      new GetObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
        VersionId: versionId,
      })
    );

    if (!response.Body) {
      throw new Error("S3 file body unavailable");
    }

    const hash = createHash("sha256");
    let downloadedSize = 0;

    for await (const chunk of response.Body as AsyncIterable<Buffer>) {
      hash.update(chunk);
      downloadedSize += chunk.length;
    }

    const downloadedHash = hash.digest("hex");

    if (
      downloadedHash !== expectedHash ||
      downloadedSize !== byteLength
    ) {
      throw new Error("S3 integrity verification failed");
    }

    if (!response.VersionId || response.VersionId === "null") {
      throw new Error("S3 version ID is missing");
    }

    return {
      bucket: S3_BUCKET,
      key,
      versionId: response.VersionId,
    };
  }
}