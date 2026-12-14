import "dotenv/config";
import multer from "multer";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { INCOMING_DIR } from "../config/storage";

export class InvalidFileTypeError extends Error {
  constructor() {
    super("Only .eml files are allowed");
    this.name = "InvalidFileTypeError";
  }
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, INCOMING_DIR);
  },

  filename: (_req, _file, cb) => {
    cb(null, `${randomUUID()}.eml`);
  },
});

const maxSizeMB = Number(
  process.env.MAX_UPLOAD_SIZE_MB || 100
);

if (!Number.isFinite(maxSizeMB) || maxSizeMB <= 0) {
  throw new Error("Invalid MAX_UPLOAD_SIZE_MB");
}
export const maxUploadBytes = maxSizeMB * 1024 * 1024;

export const upload = multer({
  storage,

  limits: {
    fileSize: maxUploadBytes,
    files: 1,
    fields: 0,
    parts: 2,
  },

  fileFilter: (_req, file, cb) => {
    const extension = path
      .extname(file.originalname)
      .toLowerCase();

    if (extension !== ".eml") {
      return cb(new InvalidFileTypeError());
    }

    cb(null, true);
  },
});
