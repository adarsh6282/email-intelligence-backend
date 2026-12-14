import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../src/generated/prisma/client";
import { assertDeletionDatabase, emailRecordOperations, removeQueueRecords, type DeletionScope } from "../src/services/email-deletion-data";
import { canonicalStoredKey, checkedPath, inventoryArtifact, removeArtifact } from "../src/services/email-deletion-files";

const fs = vi.hoisted(() => ({ lstat: vi.fn(), readdir: vi.fn(), rmdir: vi.fn(), unlink: vi.fn() }));
const hash = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal<typeof import("node:fs/promises")>(), ...fs }));
vi.mock("../src/utils/hash", () => ({ calculateSHA256: hash }));

const root = path.resolve("mock-storage-root");
const sha = "a".repeat(64);
const directory = { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
const regular = { isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true };
const emailId = "37af6317-77bb-43f2-a6ce-74a52fb4bad5";
const documentId = "89ac71ee-89f4-4aa0-ba75-47e73d8fa21d";
const fileId = "123672af-309b-48b7-bcb0-948b7d0d7301";
const sharedId = "a7f3b6c6-6f6e-4de8-94f6-d0eaccc58e90";

beforeEach(() => vi.resetAllMocks());

describe("email deletion target and queue guards", () => {
  it("recognizes only the original database", async () => {
    const query = vi.fn().mockResolvedValueOnce([{ database: "email_intelligence_e2e" }])
      .mockResolvedValueOnce([{ database: "Email-Intelligence" }]);
    const db = { $queryRaw: query } as unknown as Prisma.TransactionClient;
    await expect(assertDeletionDatabase(db)).rejects.toThrow("original Email-Intelligence");
    await expect(assertDeletionDatabase(db)).resolves.toBeUndefined();
  });

  it("refuses active jobs and checks the deletion receipt for the exact queue IDs", async () => {
    const db = {} as Prisma.TransactionClient;
    const deleteJob = vi.fn().mockResolvedValueOnce({ affected: 0 }).mockResolvedValueOnce({ affected: 1 });
    const record = { id: fileId, name: "document-processing", payloadEmailId: emailId, state: "active" };
    await expect(removeQueueRecords(db, { deleteJob }, [record])).rejects.toThrow("active");
    expect(deleteJob).not.toHaveBeenCalled();
    await expect(removeQueueRecords(db, { deleteJob }, [{ ...record, state: "completed" }])).rejects.toThrow("count changed");
    await expect(removeQueueRecords(db, { deleteJob }, [{ ...record, state: "completed" }])).resolves.toBeUndefined();
    expect(deleteJob).toHaveBeenLastCalledWith("document-processing", [fileId], expect.objectContaining({ db: expect.anything() }));
  });

  it("keeps the deletes scoped and preserves shared files and their receipts", async () => {
    const count = vi.fn().mockResolvedValue(1);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = new Proxy({}, { get: () => ({ count, deleteMany }) }) as unknown as Prisma.TransactionClient;
    const scope = {
      email: { id: emailId }, documentIds: [documentId], files: [{ id: fileId, shared: false }, { id: sharedId, shared: true }],
    } as DeletionScope;
    const operations = emailRecordOperations(db, scope);
    expect(operations.findIndex(item => item.name === "FinancialCell"))
      .toBeLessThan(operations.findIndex(item => item.name === "SourceUnit"));
    await operations.find(item => item.name === "ChunkEmbedding")!.remove();
    expect(deleteMany).toHaveBeenLastCalledWith({ where: { Chunk: { documentId: { in: [documentId] } } } });
    await operations.find(item => item.name === "ScanReceipt")!.remove();
    expect(deleteMany).toHaveBeenLastCalledWith({ where: { fileId: { in: [fileId] } } });
    await operations.find(item => item.name === "StoredFile")!.remove();
    expect(deleteMany).toHaveBeenLastCalledWith({ where: { id: { in: [fileId] }, email: { is: null }, attachments: { none: {} } } });
  });
});

describe("email deletion filesystem scope", () => {
  it("accepts canonical quarantine keys and rejects a traversal or hash mismatch", async () => {
    expect(canonicalStoredKey(`emails/${sha}.eml`, sha)).toBe(true);
    expect(canonicalStoredKey(`attachments/${sha}.bin`, sha)).toBe(true);
    expect(canonicalStoredKey(`emails/../${sha}.eml`, sha)).toBe(false);
    expect(canonicalStoredKey(`emails/${sha}.eml`, "b".repeat(64))).toBe(false);
    await expect(checkedPath(root, ["..", "other"])).rejects.toThrow("Unsafe");
    expect(fs.lstat).not.toHaveBeenCalled();
  });

  it("rejects linked paths, including junctions in intermediate directories", async () => {
    fs.lstat.mockResolvedValueOnce(directory).mockResolvedValueOnce({ ...directory, isSymbolicLink: () => true });
    await expect(checkedPath(root, ["revision", emailId])).rejects.toThrow("symbolic link or junction");
    expect(fs.lstat).toHaveBeenCalledTimes(2);
  });

  it("traverses the entire path when components repeat and verifies the file before unlinking", async () => {
    const target = path.join(root, "same", "same");
    fs.lstat.mockImplementation(async (filename: string) => filename === target ? regular : directory);
    const artifact = { root, parts: ["same", "same"], kind: "file" as const, sha256: sha };
    hash.mockResolvedValueOnce("wrong").mockResolvedValueOnce(sha);
    await expect(inventoryArtifact(artifact)).rejects.toThrow("hash mismatch");
    expect(fs.unlink).not.toHaveBeenCalled();
    await removeArtifact(artifact);
    expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("leaves shared content untouched", async () => {
    await removeArtifact({ root, parts: ["shared.bin"], kind: "file", shared: true });
    expect(fs.lstat).not.toHaveBeenCalled();
    expect(fs.unlink).not.toHaveBeenCalled();
  });
});
