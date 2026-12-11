import { prisma } from "../config/database";
import type { MalwareScanResult } from "../services/malware.service";

export class ScanRepository {
  async createReceipt(
    fileId: string,
    result: MalwareScanResult
  ) {
    const receipt = await prisma.scanReceipt.create({
      data: {
        fileId,
        scannedHash: result.scannedHash,
        engine: result.engine,
        outcome: result.outcome,
        signature: result.signature,
        detail: result.detail,
      },
    });

    // Verify the committed database record
    return prisma.scanReceipt.findUniqueOrThrow({
      where: {
        id: receipt.id,
      },
    });
  }

  async getReceipts(fileId: string) {
    return prisma.scanReceipt.findMany({
      where: {
        fileId,
      },
      orderBy: {
        createdAt: "desc",
      },
    });
  }
}