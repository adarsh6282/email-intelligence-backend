import path from "node:path";
import fs from "node:fs/promises";
import { EMAILS_DIR, INCOMING_DIR } from "../config/storage";
import { calculateSHA256 } from "../utils/hash";
import { EmailRepository } from "../repositories/email.repository";
import { withWorkspaceWriteLease } from "../config/workspace-write-lease";

export class EmailService {
  constructor(
    private readonly emailRepository: EmailRepository
  ) {}

  uploadEmail(file: Express.Multer.File) {
    return withWorkspaceWriteLease(false, signal => this.preserveAndRegister(file, signal));
  }

  private async preserveAndRegister(file: Express.Multer.File, signal: AbortSignal) {
    const incomingPath = path.resolve(file.path);

    // 1. Verify the file is inside incoming directory
    if (path.dirname(incomingPath) !== INCOMING_DIR) {
      throw new Error("Invalid upload location");
    }

    const fileStats = await fs.lstat(incomingPath);

    if (!fileStats.isFile() || fileStats.size === 0) {
      throw new Error("Invalid or empty file");
    }

    if (fileStats.size !== file.size) {
      throw new Error("File size mismatch");
    }

    // 2. Calculate SHA-256
    const sha256 = await calculateSHA256(incomingPath);

    // 3. Generate a content-based filename
    const filename = `${sha256}.eml`;

    const localKey = `emails/${filename}`;

    const finalPath = path.join(EMAILS_DIR, filename);

    // 4. Preserve the file without overwriting existing files
    signal.throwIfAborted();
    try {
      await fs.link(incomingPath, finalPath);
    } catch (error) {
      const fsError = error as NodeJS.ErrnoException;

      if (fsError.code !== "EEXIST") {
        throw error;
      }
    }

    // 5. Verify the preserved file
    const storedStats = await fs.lstat(finalPath);

    if (!storedStats.isFile()) {
      throw new Error("Invalid stored file");
    }

    const storedHash = await calculateSHA256(finalPath);

    if (
      storedHash !== sha256 ||
      storedStats.size !== fileStats.size
    ) {
      throw new Error("File integrity verification failed");
    }

    // 6. Save metadata using repository
    signal.throwIfAborted();
    const result = await this.emailRepository.createEmail({
      sha256,
      byteLength: storedStats.size,
      originalFilename: file.originalname,
      localKey,
    });

    // 7. Remove the redundant incoming file
    try {
      await fs.unlink(incomingPath);
    } catch (error) {
      console.error("Incoming file cleanup failed", error);
    }

    // 8. Return the processing information
    return {
      ...result,
      sha256,
    };
  }

  async getProcessingStatus(emailId: string) {
    return this.emailRepository.getProcessingStatus(emailId);
  }
}
