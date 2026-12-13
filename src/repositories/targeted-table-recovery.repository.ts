import { createHash } from "node:crypto";
import { prisma } from "../config/database";
import type { Prisma } from "../generated/prisma/client";

export const recoveryHash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

export class TargetedTableRecoveryRepository {
  async findIdenticalResponse(pageId: string, imageBytes: Uint8Array, dpi: number, converter: Record<string, string | number | boolean>) {
    const imageSha256 = recoveryHash(imageBytes);
    const alternatives = await prisma.pageRecovery.findMany({
      where: { pageId, imageSha256, status: "COMPLETE" },
      select: { id: true, metadata: true, rawJson: true, rawSha256: true, imageBytes: true },
      orderBy: { id: "asc" },
    });
    return alternatives.find(attempt => {
      const metadata = attempt.metadata as { dpi?: number; converter?: Record<string, unknown> } | null;
      return metadata?.dpi === dpi && metadata.converter && Object.keys(metadata.converter).length === Object.keys(converter).length &&
        Object.entries(converter).every(([key, value]) => metadata.converter?.[key] === value) &&
        attempt.rawJson && recoveryHash(attempt.rawJson) === attempt.rawSha256 &&
        recoveryHash(attempt.imageBytes) === imageSha256;
    });
  }

  async run(input: {
    pageId: string;
    imageBytes: Uint8Array;
    rotation: number;
    metadata: Prisma.InputJsonObject;
  }, extract: () => Promise<{ rawJson: string; geometry: Prisma.InputJsonValue; reusedResponseFrom?: string }>) {
    const imageSha256 = recoveryHash(input.imageBytes);
    const variantKey = recoveryHash(JSON.stringify([imageSha256, input.metadata]));
    const recovery = await prisma.pageRecovery.upsert({
      where: { pageId_variantKey: { pageId: input.pageId, variantKey } },
      update: {},
      create: { ...input, imageBytes: Uint8Array.from(input.imageBytes), variantKey, imageSha256 },
    });
    if (recovery.imageSha256 !== imageSha256 || recoveryHash(recovery.imageBytes) !== imageSha256) {
      throw new Error("Recovery image integrity check failed");
    }
    if (recovery.status === "COMPLETE") {
      if (!recovery.rawJson || recoveryHash(recovery.rawJson) !== recovery.rawSha256) {
        throw new Error("Stored recovery response failed integrity verification");
      }
      return { id: recovery.id, reused: true, rawJson: recovery.rawJson, rawSha256: recovery.rawSha256,
        metadata: recovery.metadata };
    }
    const claim = await prisma.pageRecovery.updateMany({
      where: { id: recovery.id, status: { in: ["PENDING", "FAILED"] } },
      data: { status: "PROCESSING", error: null, attempts: { increment: 1 } },
    });
    if (!claim.count) throw new Error("Recovery is already processing or has just completed. Rerun to read its result.");

    const started = performance.now();
    try {
      const { rawJson, geometry, reusedResponseFrom } = await extract();
      const rawSha256 = recoveryHash(rawJson);
      const metadata = { ...input.metadata, geometry, processingMs: Math.round(performance.now() - started),
        ...(reusedResponseFrom ? { reusedResponseFrom } : {}) };
      const stored = await prisma.pageRecovery.update({
        where: { id: recovery.id, status: "PROCESSING" },
        data: { status: "COMPLETE", rawJson, rawSha256, metadata },
      });
      if (!stored.rawJson || recoveryHash(stored.rawJson) !== rawSha256 ||
          stored.rawSha256 !== rawSha256 || recoveryHash(stored.imageBytes) !== imageSha256) {
        throw new Error("Recovery readback failed integrity verification");
      }
      return { id: stored.id, reused: false, rawJson: stored.rawJson, rawSha256, metadata };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await prisma.pageRecovery.updateMany({
        where: { id: recovery.id, status: "PROCESSING" },
        data: { status: "FAILED", error: message, metadata: {
          ...input.metadata, processingMs: Math.round(performance.now() - started),
        } },
      });
      throw new Error("Recovery " + recovery.id + " failed: " + message, { cause: error });
    }
  }
}
