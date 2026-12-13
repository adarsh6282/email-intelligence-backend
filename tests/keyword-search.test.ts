import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), find: vi.fn(), validate: vi.fn() }));
vi.mock("../src/config/database", () => ({ prisma: { $queryRaw: db.query, document: { findFirst: db.find } } }));
vi.mock("../src/services/validation.service", () => ({
  ValidationService: class { validateDocument = db.validate; },
}));

import { KeywordSearchRepository, keywordSearchSql, planIndexes } from "../src/repositories/keyword-search.repository";
import { assertKeywordEvidence, KeywordSearchService } from "../src/services/keyword-search.service";
import { parseKeywordQuery } from "../src/utils/keyword-query";
import { compareIndependentRanks } from "../src/utils/retrieval-comparison";

const scope = { emailId: "00000000-0000-0000-0000-000000000001", documentId: "00000000-0000-0000-0000-000000000002",
  financialRevision: "financial-v6", sourceSha256: "source", financialManifestHash: "manifest", financialRevisionHash: "financial" };

beforeEach(() => vi.resetAllMocks());

describe("financial keyword parsing", () => {
  it.each(["", "  ", "?! + &&", "what was it?"])("ignores empty searches (%s)", value => {
    expect(parseKeywordQuery(value)).toMatchObject({ terms: [], required: [], units: [], minimumTerms: 0 });
  });

  it("parses exact phrases, note references, scope, years and aliases", () => {
    const parsed = parseKeywordQuery('"net expenditure" Departmental Group 2023–24 GDP CPI Note 7');
    expect(parsed.phrases).toEqual(["net expenditure"]);
    expect(parsed.scopes).toEqual(["departmental group"]);
    expect(parsed.years).toEqual(["2023-24"]);
    expect(parsed.required).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "note 7", kind: "note" }),
      expect.objectContaining({ label: "net expenditure", kind: "phrase" }),
    ]));
    expect(parsed.terms).toContainEqual({ label: "gdp", expression: 'gdp OR "gross domestic product"' });
    expect(parsed.terms).toContainEqual({ label: "cpi", expression: 'cpi OR "consumer price index"' });
  });

  it("recognizes currency units, signed decimals and percentages", () => {
    const parsed = parseKeywordQuery("£m, £bn £000. (£1,234.50) −17.25%.");
    expect(parsed.units.map(({ currency, scale }) => [currency, scale])).toEqual([
      ["GBP", "1000000"], ["GBP", "1000000000"], ["GBP", "1000"],
    ]);
    expect(parsed.required.map(({ label }) => label)).toEqual(["(£1,234.50)", "-17.25%"]);
  });

  it("bounds input and treats malformed quotes, control bytes and inherited names as text", () => {
    expect(() => parseKeywordQuery("a".repeat(513))).toThrow("size limit");
    expect(() => parseKeywordQuery(Array.from({ length: 33 }, (_, index) => "x" + index).join(" "))).toThrow("clauses");
    expect(parseKeywordQuery('"audit\u0000constructor').terms).toEqual([
      { label: "audit", expression: "audit" }, { label: "constructor", expression: "constructor" },
    ]);
  });
});

describe("keyword retrieval safeguards", () => {
  it("binds parser output, scope, configuration and limit as query parameters", () => {
    const parsed = parseKeywordQuery("audit' OR 'x'); DROP TABLE \"Chunk\"; --");
    const sql = keywordSearchSql(scope, parsed, "english", 5);
    expect(sql.text).not.toContain("DROP TABLE");
    expect(sql.text).not.toContain(scope.documentId);
    expect(sql.values).toContain(scope.documentId);
    expect(sql.values).toContain(scope.financialManifestHash);
    expect(sql.text).toContain('ORDER BY score DESC, "chunkKey" ASC, "chunkId" ASC');
    expect(sql.text).toContain('AND c.revision =');
    expect(sql.text).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER)\b/);
    expect(() => keywordSearchSql(scope, parsed, "english", 51)).toThrow("limit");
  });

  it("avoids queries for punctuation and uses only parameterized reads for ordinary searches", async () => {
    const repo = new KeywordSearchRepository();
    expect((await repo.search(scope, parseKeywordQuery("!?"), "simple", 5, false)).matchedCount).toBe(0);
    expect(db.query).not.toHaveBeenCalled();
    db.query.mockResolvedValue([]);
    expect((await repo.search(scope, parseKeywordQuery("unsupported evidence"), "english", 5, false)).results).toEqual([]);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched and blocked documents before ranking", async () => {
    db.find.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: scope.documentId });
    const service = new KeywordSearchService();
    expect((await service.search(scope, "audit")).results).toEqual([]);
    expect(db.validate).not.toHaveBeenCalled();
    db.validate.mockResolvedValue({ documentId: scope.documentId, retrievalEligible: false });
    await expect(service.search(scope, "audit")).rejects.toThrow("blocks");
    expect(db.query).not.toHaveBeenCalled();
  });

  it("preserves review status and rejects stale or mutated returned evidence", () => {
    const evidence = { financialCells: [{ reviewReasons: ["Unconfirmed continuation"], verifiedCalculationInput: false }] };
    const hit = { chunkKey: "key", content: "raw", contentSha256: "hash", type: "TABLE" as const, pageNumbers: [1],
      sourceUnitIds: ["unit"], threadSegmentId: null, visualExtractionId: null, needsReview: true, evidence };
    const expected = { ...hit, evidenceJson: JSON.stringify(evidence), documentId: scope.documentId, revision: "active",
      ordinal: 1, tokenCount: 1 };
    const committed = new Map([[hit.chunkKey, expected]]);
    expect(() => assertKeywordEvidence(hit, committed)).not.toThrow();
    expect(() => assertKeywordEvidence({ ...hit, needsReview: false }, committed)).toThrow("differs");
    expect(() => assertKeywordEvidence({ ...hit, contentSha256: "stale" }, committed)).toThrow("differs");
  });

  it("collects only indexes actually named by the plan", () => {
    expect(planIndexes({ "Node Type": "Nested Loop", Plans: [
      { "Node Type": "Bitmap Index Scan", "Index Name": "lexical_index" }, { "Node Type": "Seq Scan" },
    ] })).toEqual(["lexical_index"]);
  });
});

it("compares independent rankings and physical-page coverage at each cutoff", () => {
  const h = (chunkId: string, pageNumbers: number[]) => ({ chunkId, pageNumbers });
  const lexical = [h("keyword", [3, 2]), h("shared", [2])];
  const semantic = [h("vector", []) , h("shared", [2])];
  const report = compareIndependentRanks(lexical, semantic);
  expect(report.map(value => value.k)).toEqual([5, 10, 20]);
  expect(report[0]).toMatchObject({ overlap: 1, keywordOnlyIds: ["keyword"], vectorOnlyIds: ["vector"],
    keywordPages: [2, 3], vectorPages: [2] });
});
