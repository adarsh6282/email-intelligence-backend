import "dotenv/config";
import { S3Client } from "@aws-sdk/client-s3";

const region = process.env.AWS_REGION;
const bucket = process.env.AWS_S3_BUCKET;

if (!region || !bucket) {
  throw new Error("AWS S3 configuration is missing");
}

export const S3_BUCKET = bucket;

export const s3 = new S3Client({
  region,
});