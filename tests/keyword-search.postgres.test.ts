import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { chunkingConfig } from "../src/config/chunking";
import { prisma } from "../src/config/database";
import { Prisma } from "../src/generated/prisma/client";
import { keywordSearchSql, type KeywordScope } from "../src/repositories/keyword-search.repository";
import { parseKeywordQuery } from "../src/utils/keyword-query";

const scope: KeywordScope = {
  emailId: "00000000-0000-0000-0000-000000000011", documentId: "00000000-0000-0000-0000-000000000012",
  sourceSha256: "doc-hash", financialRevision: "financial-v6", financialRevisionHash: "records", financialManifestHash: "manifest",
};
const attachment = "00000000-0000-0000-0000-000000000013";
const anotherEmail = "00000000-0000-0000-0000-000000000014";
const source = "Net expenditure Note 7. CPI inflation: −17.25%. Audit opinion.";
const cell = {
  sourceUnitId: "restricted-cell", columnHeaders: ["Departmental Group", "2023–2024"], rowHeaders: ["Net expenditure"],
  rawValue: "(£1,234.50)", currency: "GBP", scale: "1000000", verifiedCalculationInput: false,
  reviewReasons: ["Unconfirmed continuation"],
};
const percentageCell = { ...cell, sourceUnitId: "percentage-cell", rowHeaders: ["CPI inflation"],
  rawValue: "−17.25%", currency: null, scale: null };

function row(key: string, content: string, options: { revision?: string; contentSha256?: string; manifest?: string; cells?: object[] } = {}) {
  const hash = options.contentSha256 ?? createHash("sha256").update(content).digest("hex");
  const evidence = JSON.stringify({ documentSha256: scope.sourceSha256, financialRevision: scope.financialRevision,
    financialRevisionHash: scope.financialRevisionHash, financialManifestHash: options.manifest ?? scope.financialManifestHash,
    financialCells: options.cells ?? [cell, percentageCell] });
  return Prisma.sql`(${key}, ${scope.documentId}::uuid, ${options.revision ?? chunkingConfig.revision}, ${key}, ${hash},
    'TABLE', ${content}, ${evidence}, ARRAY[9], ARRAY['restricted-cell'], null::text, null::text, true)`;
}

async function search(query: string, emailId = scope.emailId, config: "english" | "simple" = "english",
  additional: Prisma.Sql[] = []) {
  const reversed = { ...cell, sourceUnitId: "different-cell", columnHeaders: ["Core Department", "2022-23"] };
  const rows = [row("a", source), row("b", source), row("z-old-revision", source, { revision: "obsolete" }),
    row("z-stale", source, { contentSha256: "stale" }), row("z-manifest", source, { manifest: "stale" }),
    row("different", "Net asset expenditure", { cells: [] }),
    row("split-scope", "Financial statement", { cells: [{ ...cell, rawValue: "42" }, reversed] }), ...additional];
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return tx.$queryRaw<{ chunkId: string; matchedTerms: string[]; matchedFinancialSourceIds: string[];
      evidenceJson: string; needsReview: boolean }[]>(Prisma.sql`
      WITH "Document"(id, "attachmentId", "sourceSha256") AS (VALUES (${scope.documentId}::uuid, ${attachment}::uuid, ${scope.sourceSha256})),
        "Attachment"(id, "emailId") AS (VALUES (${attachment}::uuid, ${scope.emailId}::uuid)),
        "Chunk"(id, "documentId", revision, "chunkKey", "contentSha256", type, content, "evidenceJson", "pageNumbers",
          "sourceUnitIds", "threadSegmentId", "visualExtractionId", "needsReview") AS (VALUES ${Prisma.join(rows)})
      SELECT * FROM (${keywordSearchSql({ ...scope, emailId }, parseKeywordQuery(query), config, 10)}) hits
    `);
  });
}

describe.skipIf(process.env.TEST_KEYWORD_POSTGRES !== "1")("PostgreSQL keyword search in a read-only transaction", () => {
  afterAll(() => prisma.$disconnect());

  it("uses real full-text parsing, strict phrases and deterministic ties while excluding stale revisions and email mismatches", async () => {
    for (const config of ["english", "simple"] as const) {
      const rows = await search('"net expenditure" note 7', scope.emailId, config);
      expect(rows.map(result => result.chunkId)).toEqual(["a", "b"]);
    }
    expect(await search("audit opinion", anotherEmail)).toEqual([]);
    expect(await search("lunar reactor")).toEqual([]);
  });

  it("matches year, currency scale and exact signed numeric values on the same scoped evidence cell", async () => {
    const match = await search("Departmental Group 2023-24 £m −£1,234.50");
    expect(match.map(result => result.chunkId)).toEqual(["a", "b"]);
    expect(match[0]).toMatchObject({ needsReview: true, matchedFinancialSourceIds: ["restricted-cell"] });
    expect(JSON.parse(match[0]!.evidenceJson).financialCells[0]).toMatchObject({
      verifiedCalculationInput: false, reviewReasons: ["Unconfirmed continuation"],
    });
    expect(await search("Departmental Group 2023-24 £bn −£1,234.50")).toEqual([]);
    expect(await search("Departmental Group 2023-24 £1,234.50")).toEqual([]);
    expect(await search("Departmental Group 2022-23 −£1,234.50")).toEqual([]);
    expect(await search("Departmental Group 2023-24 −£1,234.51")).toEqual([]);
  });

  it("distinguishes a signed percentage from its positive and monetary forms", async () => {
    expect((await search("CPI −17.25%")).map(result => result.chunkId)).toEqual(["a", "b"]);
    expect(await search("CPI 17.25%")).toEqual([]);
    expect(await search("CPI £17.25")).toEqual([]);
  });

  it("distinguishes before-tax and after-tax cells even when their terms appear in the same chunk", async () => {
    const before = { ...cell, rowHeaders: ["Net expenditure before tax"] };
    const after = { ...cell, rowHeaders: ["Net expenditure after tax"] };
    const holding = "Net expenditure after tax";
    const rows = await search("Departmental Group net expenditure after tax", scope.emailId, "english", [
      row("z-before", holding, { cells: [before] }), row("z-after", holding, { cells: [after] }),
    ]);
    expect(rows.map(result => result.chunkId)).toEqual(["z-after"]);
  });

  it("finds restatement language in both configurations and keeps the requested year constraint", async () => {
    for (const config of ["english", "simple"] as const) {
      const rows = await search("Restated previous year 2023-24 figures", scope.emailId, config, [
        row("z-aligned", "The 2023/24 restatement is described in Note 27.", { cells: [] }),
        row("z-different", "Accounts were restated for 2022–23.", { cells: [] }),
      ]);
      expect(rows.map(result => result.chunkId)).toEqual(["z-aligned"]);
    }
  });
});
