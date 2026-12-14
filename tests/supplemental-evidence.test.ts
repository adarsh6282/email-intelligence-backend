import { describe, expect, it, vi } from "vitest";
import { chunkingConfig, supplementalChunkRevision } from "../src/config/chunking";
import { committedChunkRevision, eligibleRecovery, normalizedRecoveryText } from "../src/services/supplemental-evidence";
import { sha256 } from "../src/utils/financial-v6-evidence";
import { answerCacheRevision } from "../src/repositories/answer.repository";
import type { AnswerRevision } from "../src/types/answer.types";

vi.mock("../src/config/database", () => ({ prisma: {} }));

const documentId = "assessment-document";
const sourceSha256 = "source";
const realText = "Original accounting policy explanation recovered from the physical page.";
const recovery = (texts: { text: string; prov: { page_no: number }[] }[], pages = { "1": {} }, status = "success") =>
  JSON.stringify({ status, document: { json_content: { pages, texts } } });

describe("supplemental evidence", () => {
  it("accepts improved one-page OCR text with provenance and discards duplicate or unmapped blocks", () => {
    const valid = { text: realText, prov: [{ page_no: 1 }] };
    const unmapped = { text: "An unrelated page should never enter this result", prov: [{ page_no: 2 }] };
    expect(normalizedRecoveryText(recovery([valid, valid, unmapped]), 5)).toBe(realText);
    expect(normalizedRecoveryText(recovery([valid]), realText.length)).toBeNull();
    expect(normalizedRecoveryText(recovery([unmapped]), 0)).toBeNull();
    expect(normalizedRecoveryText(recovery([valid], { "2": {} }), 0)).toBeNull();
    expect(normalizedRecoveryText(recovery([valid], { "1": {} }, "failure"), 0)).toBeNull();
  });

  it("keeps picture-only warnings out of the OCR recovery budget", () => {
    expect(eligibleRecovery(["Visual content extraction pending", "VISUAL_CONTENT_REVIEW"])).toBe(false);
    expect(eligibleRecovery(["LOW_TEXT_CONTENT", "VISUAL_CONTENT_REVIEW"])).toBe(true);
  });

  it("selects a supplemental revision only from an intact, scoped validation report", () => {
    const revision = supplementalChunkRevision("f".repeat(64));
    const report = { reportJson: JSON.stringify({ documentId, sourceSha256, chunkRevision: revision }), reportSha256: "" };
    report.reportSha256 = sha256(report.reportJson);
    expect(committedChunkRevision(null, documentId, sourceSha256)).toBe(chunkingConfig.revision);
    expect(committedChunkRevision(report, documentId, sourceSha256)).toBe(revision);
    expect(() => committedChunkRevision(report, "another document", sourceSha256)).toThrow("scope");
    expect(() => committedChunkRevision({ ...report, reportSha256: "incorrect" }, documentId, sourceSha256)).toThrow("scope");
  });

  it("invalidates the prior cache identity while preserving the stored history identity", () => {
    const original = { documentId, sourceSha256, chunkRevision: chunkingConfig.revision, chunkOutputHash: "earlier" } as AnswerRevision;
    const resumed = { ...original, chunkRevision: supplementalChunkRevision("f".repeat(64)), chunkOutputHash: "supplemented" };
    expect(answerCacheRevision(resumed)).not.toBe(answerCacheRevision(original));
  });
});
