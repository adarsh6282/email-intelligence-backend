import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { e2eRoot, workspaceProfile } from "./workspace-profile";

const isolated = workspaceProfile === "e2e";
const target = isolated ? JSON.parse(readFileSync(path.join(e2eRoot, "s3.json"), "utf8")) as {
  region?: string; bucket?: string;
} : { region: process.env.AWS_REGION, bucket: process.env.AWS_S3_BUCKET };

if (!target.region || !target.bucket) {
  throw new Error("AWS S3 configuration is missing");
}
if (isolated && (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(target.region) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(target.bucket))) {
  throw new Error("Invalid E2E S3 bucket or region");
}

export const S3_BUCKET = target.bucket;
const originalsPrefix = isolated ? "e2e-assessment/originals/" : "originals/";

export const s3 = new S3Client({
  region: target.region,
  ...(isolated ? { credentials: fromIni({ profile: "email-to-answer-e2e" }) } : {}),
});

export function originalObjectKey(localKey: string) {
  return originalsPrefix + localKey;
}
