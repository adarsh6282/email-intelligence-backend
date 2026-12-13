import { describe, expect, it, vi } from "vitest";
import { hybridRetrievalDefaults } from "../src/config/hybrid-retrieval";
import { presentSearchRow } from "../src/repositories/vector-search.repository";
import { EvidenceRerankingService } from "../src/services/evidence-reranking.service";
import type { HybridSearchService } from "../src/services/hybrid-search.service";
import type { HybridEvidenceHit } from "../src/utils/evidence-reranking";
import { analyzeFinancialQuery, decomposeFinancialQuery } from "../src/utils/financial-query-analysis";
import { parseKeywordQuery } from "../src/utils/keyword-query";
import { narrativeValue, type NumericSourceUnit } from "../src/utils/numeric-evidence";

vi.mock("../src/config/database", () => ({ prisma: {} }));

const scope = { documentId: "00000000-0000-0000-0000-000000000001", emailId: "00000000-0000-0000-0000-000000000002" };
const revision = "active";
const financialRevision = "financial-v6";
type Run = Awaited<ReturnType<HybridSearchService["search"]>>;
type Prepared = Awaited<ReturnType<HybridSearchService["prepare"]>>;

function hit(chunkId: string, content: string, options: {
  type?: HybridEvidenceHit["type"]; cells?: unknown[]; hash?: string; sourceIds?: string[]; page?: number; needsReview?: boolean;
  authority?: string; rrfScore?: number;
} = {}): HybridEvidenceHit {
  const type = options.type ?? "NARRATIVE";
  return {
    ...presentSearchRow({
      chunkId, documentId: scope.documentId, chunkKey: "key-" + chunkId, revision, contentSha256: options.hash ?? "hash-" + chunkId,
      content, type, pageNumbers: type === "EMAIL" ? [] : [options.page ?? 7], sourceUnitIds: options.sourceIds ??
        ["source-" + chunkId, ...options.cells?.flatMap(entry => {
          const item = entry as { sourceUnitId?: string };
          return item.sourceUnitId ? [item.sourceUnitId] : [];
        }) ?? []],
      threadSegmentId: type === "EMAIL" ? "segment-" + chunkId : null, visualExtractionId: type === "CHART" ? "chart" : null,
      needsReview: options.needsReview ?? false,
      evidenceJson: JSON.stringify({ financialRevision, authority: options.authority, financialCells: options.cells ?? [] }),
    }),
    financialRevision, rrfScore: options.rrfScore ?? 0.02, vectorRank: 1, keywordRank: null,
    vectorSimilarity: 0.85, keywordScore: null, retrievalSource: "VECTOR", matchedTerms: [], matchedFinancialSourceIds: [],
  };
}

function cell(sourceUnitId: string, label: string, period: string, scopeLabel: string, original = "42") {
  return {
    sourceUnitId, rawValue: original, columnHeaders: [period, scopeLabel], rowHeaders: [label], measurementType: "MONETARY",
    currency: "GBP", scale: "1000000", status: "CANDIDATE", headerUnitIds: ["header"], contextUnitIds: ["context"],
    reviewReasons: ["Unconfirmed continuation"], calculationStatus: "RESTRICTED", verifiedCalculationInput: false,
  };
}

function run(query: string, results: HybridEvidenceHit[]): Run {
  return {
    query, scope, chunkRevision: revision, financialRevision, chunkOutputHash: "verified", config: hybridRetrievalDefaults,
    status: "COMPLETE", verificationMs: 1, vectorMs: 2, keywordMs: 3, totalDurationMs: 4, vector: [], keyword: [], results,
    diagnostics: { vectorCandidateCount: results.length, keywordCandidateCount: 0, keywordMatchCount: 0,
      mergedCandidateCount: results.length, overlap: 0, bothChannelsContributed: false, finalResultCount: results.length,
      reviewResultCount: results.filter(item => item.needsReview).length, missingVisualPages: [7] },
  };
}

const subject = "total operating expenditure";
const amountQuery = "What was the total operating expenditure?";
const comparison = "Compare Departmental Group net expenditure after tax in 2024-25 and restated 2023–24.";
const service = new EvidenceRerankingService();

function backingSources(...hits: HybridEvidenceHit[]) {
  const sources = new Map<string, NumericSourceUnit>();
  for (const hit of hits) {
    const cellIds = new Set(hit.financialEvidence.map(cell => cell.sourceUnitId));
    for (const id of hit.sourceUnitIds) {
      if (!cellIds.has(id)) sources.set(id, sourceUnit(id, hit.content.replace(/^Section:\s*/i, ""), hit.pageNumbers));
    }
    for (const cell of hit.financialEvidence) {
      if (cell.sourceUnitId && cell.rawValue !== undefined) {
        sources.set(cell.sourceUnitId, { ...sourceUnit(cell.sourceUnitId, cell.rawValue, hit.pageNumbers), type: "TABLE_CELL" });
      }
    }
  }
  return sources;
}

function sourceUnit(id: string, rawText: string, pageNumbers: number[]): NumericSourceUnit {
  return { id, rawText, pageNumbers, batchId: "batch", parentSourceKey: "#/picture", type: "TEXT", label: "text", provenanceJson: "[]" };
}

const testService = {
  rerank(original: Run, options?: Parameters<typeof service.rerank>[1]) {
    const sources = backingSources(...original.results);
    return service.rerank(original, options, [], id => sources.get(id));
  },
};

describe("financial query analysis and decomposition", () => {
  it("identifies requested amounts, definitions, percentages, ratios, audit, email, and charts", () => {
    for (const [question, kind] of [
      [amountQuery, "amount"], ["What is total operating expenditure?", "definition"],
      ["What was GDP growth?", "percentage"], ["What was the liquidity ratio?", "ratio"],
      ["What was the audit opinion?", "audit"], ["Was the review approved?", "email"], ["Show the chart of sales", "chart"],
    ]) expect(analyzeFinancialQuery(question).topics[0]?.kind).toBe(kind);
    expect(analyzeFinancialQuery("Calculate the difference in sales on physical PDF page 14")).toMatchObject({
      arithmetic: true, pageRanges: [{ first: 14, last: 14 }],
    });
  });

  it("retains the original question, distinct periods, scope, and requested restatement across bounded subqueries", () => {
    const intent = analyzeFinancialQuery(comparison);
    expect(intent.originalQuery).toBe(comparison);
    expect(intent.requirements.map(({ period, scope, restated }) => [period, scope, restated])).toEqual([
      ["2024-25", "DEPARTMENTAL_GROUP", false], ["2023-24", "DEPARTMENTAL_GROUP", true],
    ]);
    expect(decomposeFinancialQuery(intent, 4)).toEqual([
      "net expenditure after tax", "net expenditure after tax 2024-25", "net expenditure after tax 2023-24",
      "net expenditure after tax departmental group 2023-24 restated",
    ]);
    expect(decomposeFinancialQuery(intent, 2)).toHaveLength(2);
    expect(decomposeFinancialQuery(intent, 0)).toEqual([]);
    expect(analyzeFinancialQuery("Compare current and previous financial years for net expenditure").periods)
      .toEqual(["current financial year", "previous financial year"]);
  });

  it("distinguishes combined core scope and preserves each explicit topic", () => {
    const analysis = analyzeFinancialQuery("What were Core Department and Agencies assets and liabilities in 2024/25?");
    expect(analysis.scopes).toEqual(["CORE_AND_AGENCIES"]);
    expect(analysis.topics.map(topic => topic.metricQuery)).toEqual(["assets", "liabilities"]);
    expect(decomposeFinancialQuery(analysis, 2)).toEqual(["assets", "liabilities"]);
  });
});

describe("evidence classification and selection", () => {
  it("promotes a relevant amount over a definition, unrelated currency and a repeated email question", () => {
    const definition = hit("def", "Total operating expenditure is defined as day-to-day spending.", { rrfScore: 0.04 });
    const amount = hit("amount", "Section: £42m Total Operating Expenditure", { needsReview: true });
    const unrelated = hit("unrelated", "Capital grants were £90m.");
    const repetition = hit("question", "Q2. What was total operating expenditure?", { type: "EMAIL" });
    const result = testService.rerank(run(amountQuery, [definition, repetition, unrelated, amount]));
    expect(result.selected.map(value => value.hit.chunkId)).toEqual(["amount", "def"]);
    expect(result.reranked[0]).toMatchObject({ originalHybridRank: 4, rerankedPosition: 1, potentialAnswerBearing: true,
      verifiedCalculationInput: false, hit: { needsReview: true } });
    expect(result.reranked.find(row => row.hit.chunkId === "question")?.classification).toBe("QUESTION_REPETITION");
    expect(result.missingEvidence).toContain("MISSING_VISUAL_EVIDENCE");
    expect(result.verifiedCalculationInputCount).toBe(0);
    expect(testService.rerank(run("Define total operating expenditure", [amount, definition])).selected[0]?.hit.chunkId).toBe("def");
  });

  it("requires association with the subject in the same span or financial cell", () => {
    const misleading = hit("misleading", subject + " remained stable, but capital grants were £90m.");
    const table = hit("same-table", "...", { type: "TABLE", cells: [
      cell("x", "Capital grants", "2024-25", "Group"),
      { ...cell("y", subject, "2024-25", "Group"), rawValue: "", status: "MISSING" },
    ] });
    const result = testService.rerank(run(amountQuery, [misleading, table]));
    expect(result.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(result.reranked.every(candidate => !candidate.potentialAnswerBearing)).toBe(true);
    expect(result.missingEvidence).toContain("MISSING_RELEVANT_NUMERIC_VALUE");
    const unsupported = testService.rerank(run("How much was spent on a submarine museum?", [hit("money", "Energy spending was £9m.")]));
    expect(unsupported.missingEvidence).toContain("NO_MATCHING_SUBJECT_EVIDENCE");
    expect(unsupported.selected).toEqual([]);
  });

  it("requires each requested period and does not equate bare Group or Core Department and Agencies with Departmental Group", () => {
    const label = "Total net expenditure after tax";
    const current = hit("current", label, { type: "TABLE", cells: [cell("c", label, "2024-25", "Departmental Group")] });
    const ambiguous = hit("ambiguous", label, { type: "TABLE", cells: [cell("a", label, "2023-24 (Restated)", "Group")] });
    const other = hit("core", label, { type: "TABLE", cells: [cell("o", label, "2023-24 (Restated)", "Core Department and Agencies")] });
    const prior = hit("prior", label, { type: "TABLE", cells: [cell("p", label, "2023–24 (Restated)", "Departmental Group")],
      needsReview: true });
    const incomplete = testService.rerank(run(comparison, [current, ambiguous, other]));
    expect(incomplete.coverage.map(item => [item.period, item.covered])).toEqual([["2024-25", true], ["2023-24", false]]);
    expect(incomplete.reranked.find(row => row.hit.chunkId === "ambiguous")?.matches).toContainEqual(expect.objectContaining({
      scope: "POSSIBLE", potential: false,
    }));
    expect(incomplete.missingEvidence).toContain("MISSING_REQUESTED_SCOPE");
    expect(incomplete.missingEvidence).toContain("MISSING_EXPLICIT_SCOPE_HEADER_FOR_PERIOD");
    expect(incomplete.coverageStatus).toBe("PARTIAL");
    const complete = testService.rerank(run(comparison, [ambiguous, current, prior]));
    expect(complete.coverage.map(item => item.evidenceIds)).toEqual([["current"], ["prior"]]);
    expect(complete.status).toBe("POTENTIAL_EVIDENCE");
    expect(complete.reranked.find(row => row.hit.chunkId === "prior")).toMatchObject({
      verifiedCalculationInput: false, reviewReasons: ["Unconfirmed continuation"],
    });
  });

  it("deduplicates a shared cell and preserves complementary periods and topics within topK", () => {
    const asset = cell("asset", "Assets", "2024-25", "Departmental Group");
    const liability = cell("liability", "Liabilities", "2024-25", "Departmental Group");
    const duplicate = hit("asset-copy", "Overlapping assets heading", { type: "TABLE", cells: [asset] });
    const original = hit("asset", "Assets", { type: "TABLE", cells: [asset] });
    const other = hit("liability", "Liabilities", { type: "TABLE", cells: [liability] });
    const question = "What were Departmental Group assets and liabilities in 2024-25?";
    const result = testService.rerank(run(question, [original, duplicate, other]), { topK: 2 });
    expect(result.selected.map(candidate => candidate.hit.chunkId)).toEqual(["asset", "liability"]);
    expect(result.coverage.every(item => item.covered)).toBe(true);
    const wider = testService.rerank(run(question, [original, duplicate, other]), { topK: 3 });
    expect(wider.selected).toHaveLength(2);
  });

  it("distinguishes approximate chart readings and leaves arithmetic blocked", () => {
    const chart = hit("chart", "Chart caption: Operating expenditure\nExtracted headers: 2024-25\nChart row 1: £4m", { type: "CHART" });
    expect(testService.rerank(run("What was the exact operating expenditure in 2024-25?", [chart])).status)
      .toBe("INSUFFICIENT_EVIDENCE");
    const values = hit("row", "Table", { type: "TABLE", cells: [
      cell("c", "Net expenditure", "2024-25", "Departmental Group"),
      cell("p", "Net expenditure", "2023-24", "Departmental Group"),
    ] });
    const arithmetic = testService.rerank(run("Calculate the difference in Departmental Group net expenditure for 2024-25 and 2023-24", [values]));
    expect(arithmetic.coverage.every(item => item.covered)).toBe(true);
    expect(arithmetic.missingEvidence).toContain("NO_VERIFIED_CALCULATION_INPUTS");
    expect(arithmetic.status).toBe("INSUFFICIENT_EVIDENCE");
  });

  it("recognizes a current email instruction and exposes review flags independently of relevance", () => {
    const query = "What is the final email deadline?";
    const historic = hit("earlier", "The deadline is 2 April.", { type: "EMAIL", authority: "historical-content" });
    const current = hit("current", "Please submit the review by 10 April.", { type: "EMAIL", authority: "current-message", needsReview: true });
    const repeat = hit("repeat", query, { type: "EMAIL", authority: "current-message" });
    const result = testService.rerank(run(query, [repeat, historic, current]));
    expect(result.selected[0]).toMatchObject({ potentialAnswerBearing: true, hit: { chunkId: "current", needsReview: true } });
    expect(result.reranked.find(item => item.hit.chunkId === "earlier")?.potentialAnswerBearing).toBe(false);
    expect(result.reranked.find(item => item.hit.chunkId === "repeat")?.questionOnly).toBe(true);
  });

  it("uses deterministic original-rank tie-breaking and honors physical pages", () => {
    const first = hit("b", "Total operating expenditure was £5m.", { page: 14 });
    const second = hit("a", "Total operating expenditure was £6m.", { page: 14 });
    const wrong = hit("other", "Total operating expenditure was £7m.", { page: 21 });
    const query = "What was total operating expenditure on physical page 14?";
    const result = testService.rerank(run(query, [first, wrong, second]));
    expect(result.reranked.map(item => item.hit.chunkId)).toEqual(["b", "a", "other"]);
    expect(result.reranked[2]?.potentialAnswerBearing).toBe(false);
  });
});

it("uses one original hybrid run and a bounded set of keyword-only subqueries under one prepared scope", async () => {
  const keyword = vi.fn<Prepared["searchKeyword"]>().mockImplementation(async query => ({
    originalQuery: query, parsed: parseKeywordQuery(query), config: "simple", results: [], returnedCount: 0,
    matchedCount: 0, databaseWallMs: 0, plan: null, indexesUsed: [],
  }));
  const search = vi.fn<Prepared["search"]>().mockImplementation(async query => run(query, []));
  const prepare = vi.fn<HybridSearchService["prepare"]>().mockResolvedValue({
    verificationMs: 1, search, searchKeyword: keyword, sourceUnit: () => undefined,
  });
  keyword.mockRejectedValueOnce(new Error("database unavailable"));
  const service = new EvidenceRerankingService({ prepare });
  const result = await service.search(scope, comparison, { maxAdditionalSearches: 2 });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(search).toHaveBeenCalledExactlyOnceWith(comparison);
  expect(keyword).toHaveBeenCalledTimes(2);
  expect(result.decomposition[0]).toMatchObject({ matched: null, error: "database unavailable" });
  expect(result.status).toBe("INSUFFICIENT_EVIDENCE");
});

it("selects the second period from decomposition and keeps its original RRF rank absent", async () => {
  const label = "Net expenditure after tax";
  const future = hit("current", label, { type: "TABLE", cells: [cell("c", label, "2024-25", "Departmental Group")] });
  const found = hit("prior", label, { type: "TABLE", cells: [cell("p", label, "2023-24 (Restated)", "Departmental Group")] });
  const search = vi.fn<Prepared["search"]>().mockResolvedValue(run(comparison, [future]));
  const searchKeyword = vi.fn<Prepared["searchKeyword"]>().mockImplementation(async query => {
    const results = query.includes("2023-24") ? [{ ...found, score: 2 }] : [];
    return { originalQuery: query, config: "simple", parsed: parseKeywordQuery(query), results,
      returnedCount: results.length, matchedCount: results.length, databaseWallMs: 0, plan: null, indexesUsed: [] };
  });
  const sources = backingSources(future, found);
  const prepare = vi.fn<HybridSearchService["prepare"]>().mockResolvedValue({
    verificationMs: 1, search, searchKeyword, sourceUnit: id => sources.get(id),
  });
  const result = await new EvidenceRerankingService({ prepare }).search(scope, comparison, { topK: 2, maxAdditionalSearches: 3 });
  expect(result.selected.find(item => item.hit.chunkId === "prior")).toMatchObject({
    originalHybridRank: null, retrievalQueries: ["net expenditure after tax 2023-24"], potentialAnswerBearing: true,
  });
  expect(result.coverage.map(item => item.evidenceIds)).toEqual([["current"], ["prior"]]);
});

describe("source-backed numeric regression cases", () => {
  it.each([
    ["£65bn", "1000000000", "65"], ["£65 billion", "1000000000", "65"],
    ["£36.5bn", "1000000000", "36.5"], ["£1,250m", "1000000", "1250"],
    ["£1.25 million", "1000000", "1.25"], ["(£23m)", "1000000", "-23"],
  ])("links %s on either side of a metric", (token, scale, numericValue) => {
    for (const text of [token + " Total Operating Expenditure", "Total Operating Expenditure was " + token + "."]) {
      const chunk = hit("amount", "Section: " + text);
      const result = testService.rerank(run(amountQuery, [chunk]));
      expect(result.coverageStatus).toBe("ALL_POTENTIAL");
      expect(result.selected[0]?.matches[0]).toMatchObject({ value: { original: token, numericValue, scale, currency: "GBP" },
        association: { kind: "SOURCE_TEXT", sourceUnitId: "source-amount",
          start: text.indexOf(token), end: text.indexOf(token) + token.length } });
    }
  });

  it("joins a split heading only with raw SourceUnits and aligned same-picture geometry", () => {
    const chunk = hit("split", "Section: £42bn\n\nTotal Operating Expenditure", { sourceIds: ["amount", "label"], needsReview: true });
    const number = { ...sourceUnit("amount", "£42bn", [7]), label: "section_header", provenanceJson: JSON.stringify([
      { page_no: 7, bbox: { l: 100, r: 155, t: 170, b: 155, coord_origin: "BOTTOMLEFT" } },
    ]) };
    const label = { ...sourceUnit("label", "Total Operating Expenditure", [7]), provenanceJson: JSON.stringify([
      { page_no: 7, bbox: { l: 98, r: 157, t: 148, b: 124, coord_origin: "BOTTOMLEFT" } },
    ]) };
    const sources = new Map([["amount", number], ["label", label]]);
    const result = service.rerank(run(amountQuery, [chunk]), {}, [], id => sources.get(id));
    expect(result.selected[0]?.matches[0]).toMatchObject({ value: { original: "£42bn" }, potential: true,
      association: { kind: "ALIGNED_HEADING_LABEL", sourceUnitId: "amount", labelSourceUnitId: "label", start: 0, end: 5 } });
    expect(result.visualEvidence.relevantMissingPages).toEqual([7]);
    expect(result.visualEvidence.requestedVisualCoverageUnresolved).toBe(false);
    expect(result.selected[0]?.verifiedCalculationInput).toBe(false);
    for (const invalid of [{ ...label, pageNumbers: [8] }, { ...label, parentSourceKey: "#/otherPicture" },
      { ...label, provenanceJson: label.provenanceJson.replace('"l":98,"r":157', '"l":190,"r":250') }]) {
      sources.set("label", invalid);
      const rejected = service.rerank(run(amountQuery, [chunk]), {}, [], id => sources.get(id));
      expect(rejected.coverageStatus).toBe("NONE");
      expect(rejected.reranked[0]?.matches[0]?.rejectionReasons).toContain("UNCONFIRMED_HEADING_LABEL_LAYOUT");
    }
  });

  it("rejects numeric text without a matching primary source reference", () => {
    const chunk = hit("synthetic", "Table title: Total operating expenditure was £42m.");
    for (const unit of [undefined, sourceUnit("not-linked", chunk.content, [7]),
      sourceUnit("source-synthetic", "Total operating expenditure was £43m.", [7])]) {
      const rejected = service.rerank(run(amountQuery, [chunk]), {}, [], () => unit);
      expect(rejected.coverageStatus).toBe("NONE");
      expect(rejected.reranked[0]?.matches[0]?.rejectionReasons).toContain("NUMERIC_TEXT_NOT_FOUND_IN_LINKED_SOURCE");
    }
  });

  it("uses source-backed table titles and captions alongside structured cells", () => {
    for (const prefix of ["Table title: ", "Caption: ", "Financial summary: "]) {
      const content = prefix + "Total operating expenditure (£42m)";
      const chunk = hit("title", content, { type: "TABLE", cells: [cell("unrelated", "Capital grants", "2024-25", "Group")] });
      const sources = backingSources(chunk);
      sources.set("source-title", sourceUnit("source-title", content.slice(prefix.length), [7]));
      const result = service.rerank(run(amountQuery, [chunk]), {}, [], id => sources.get(id));
      expect(result.selected[0]?.matches[0]).toMatchObject({ value: { numericValue: "-42", currency: "GBP" },
        association: { kind: "SOURCE_TEXT", sourceUnitId: "source-title" } });
    }
  });

  it("recognizes relevant percentages and rejects per-capita and unrelated percentages", () => {
    const aggregate = hit("aggregate", "GDP growth was 1.3%.");
    const perCapita = hit("per-capita", "GDP per capita growth was 2.4%.");
    const cpi = hit("cpi", "CPI inflation was 2.4%.");
    const unrelated = hit("unrelated", "CPI was stable and unemployment was 1.3%.");
    const unrelatedClause = hit("same-sentence", "In its discussion of CPI inflation, the report gave unemployment as 1.3%.");
    const gdp = testService.rerank(run("What was GDP growth?", [perCapita, aggregate]));
    expect(gdp.selected.map(candidate => candidate.hit.chunkId)).toEqual(["aggregate"]);
    expect(gdp.selected[0]?.matches[0]?.value).toMatchObject({ original: "1.3%", measurement: "percentage" });
    const result = testService.rerank(run("What was CPI inflation?", [unrelated, unrelatedClause, cpi]));
    expect(result.selected[0]?.matches[0]?.value?.original).toBe("2.4%");
    expect(result.reranked.find(candidate => candidate.hit.chunkId === "same-sentence")?.matches[0]?.rejectionReasons)
      .toContain("NUMERIC_TOKEN_NOT_ASSOCIATED_WITH_METRIC");
  });

  it("rejects dates, notes, page references, unrelated figures and the unsupported subject", () => {
    expect(narrativeValue("2024–25, note 5, section 7.1, page 12")).toBeNull();
    const misleading = hit("mixed", "Total operating expenditure was discussed and capital grants were £90m.");
    expect(testService.rerank(run(amountQuery, [misleading])).coverageStatus).toBe("NONE");
    const lunar = testService.rerank(run("How much did HM Treasury spend on lunar colonisation?", [
      hit("lunar-miss", "HM Treasury spent £40m on grant administration."),
    ]));
    expect(lunar.missingEvidence).toEqual(expect.arrayContaining(["NO_MATCHING_SUBJECT_EVIDENCE", "MISSING_RELEVANT_NUMERIC_VALUE"]));
    expect(lunar.selected).toEqual([]);
  });
});
