import "dotenv/config";

const executable = process.env.CLAMAV_PATH;
const databaseDir = process.env.CLAMAV_DATABASE_DIR;
const timeout = Number(
  process.env.CLAMAV_SCAN_TIMEOUT_MS || 300000
);

if (!executable || !databaseDir) {
  throw new Error("ClamAV configuration is missing");
}

if (!Number.isSafeInteger(timeout) || timeout <= 0) {
  throw new Error("Invalid ClamAV timeout");
}

export const clamavConfig = {
  executable,
  databaseDir,
  timeout,
  maxFileSize: "100M",
  maxScanSize: "400M",
  maxRecursion: 17,
  maxFiles: 10000,
  maxSignatureAgeDays: 7,
};