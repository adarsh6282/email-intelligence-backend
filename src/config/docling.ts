import "dotenv/config";

export const doclingConfig = {
  baseURL:
    process.env.DOCLING_URL ||
    "http://127.0.0.1:5001",

  timeout: Number(
    process.env.DOCLING_TIMEOUT_MS || 660000
  ),

  ocrPreset:
    process.env.DOCLING_OCR_PRESET || "rapidocr",

  tablePreset:
    process.env.DOCLING_TABLE_PRESET ||
    "tableformer_v1_accurate",

  batchSize: Number(
    process.env.DOCLING_BATCH_SIZE || 5
  ),
};

if (
  doclingConfig.baseURL !== "http://127.0.0.1:5001"
) {
  throw new Error("Only local Docling is permitted");
}

if (
  !Number.isSafeInteger(doclingConfig.timeout) ||
  doclingConfig.timeout <= 0 ||
  !Number.isSafeInteger(doclingConfig.batchSize) ||
  doclingConfig.batchSize <= 0
) {
  throw new Error("Invalid Docling configuration");
}