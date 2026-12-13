import { financialKeywordAliases, parseKeywordQuery } from "./keyword-query";

export type FinancialScope = "DEPARTMENTAL_GROUP" | "CORE_DEPARTMENT" | "CORE_AND_AGENCIES" | "AMBIGUOUS_GROUP";
export type QueryKind = "amount" | "percentage" | "ratio" | "numeric" | "definition" | "audit" | "email" | "chart" | "general";

const scopeNames: Record<FinancialScope, string> = {
  DEPARTMENTAL_GROUP: "departmental group",
  CORE_DEPARTMENT: "core department",
  CORE_AND_AGENCIES: "core department and agencies",
  AMBIGUOUS_GROUP: "group",
};
const group = /\bdepartmental\s+group\b/g;
const coreAndAgencies = /\bcore\s+(?:department|treasury)\s*(?:&|and)\s*(?:departmental\s+)?agencies\b/g;
const core = /\bcore\s+(?:department|treasury)\b/g;
const years = /\b((?:19|20)\d{2})\s*[-/]\s*(\d{4}|\d{2})\b/g;
const relative = /\b(current|previous|prior|last)\s+(?:financial\s+)?(?:year|period)\b/g;
const yearEnd = /\b(?:(?:year|period)\s+(?:ended|ending)|as\s+(?:at|of))\s+(?:[0-9]{1,2}\s+(?:[a-z]+\s+)?|[a-z]+\s+\d{1,2},?\s+)?((?:19|20)\d{2})\b(?!\s*[-/]\s*\d)/g;
const restatement = /\brestat(?:e|ed|es|ing|ements?)\b/g;
const pages = /\b(?:physical\s+)?(?:pdf\s+)?pages?\s+#?(\d+)(?:\s*(?:-|–|to)\s*(\d+))?/g;
const questionWords = new Set(("a an and as of on in to by at for from with or is be are was were what which when where who how " +
  "it the this that these those their both me please can could should would do did does tell show list report provide find " +
  "compare compared comparison comparing versus vs between against difference change calculate compute amount amounts value values " +
  "figure figures exact approximate number numbers percentage percent ratio rate year years period periods financial current previous " +
  "prior last ending ended much many about according attachment document pdf page pages using requested restated restatement aggregate " +
  "definition define mean means explain describe").split(" "));

export function normalizeFinancialText(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[‐‑‒–—−]/g, "-").replace(/\s+/g, " ").trim();
}

export function scopeLabelsIn(text: string): FinancialScope[] {
  let clean = normalizeFinancialText(text);
  const found = new Set<FinancialScope>();
  for (const [pattern, scope] of [[group, "DEPARTMENTAL_GROUP"], [coreAndAgencies, "CORE_AND_AGENCIES"],
    [core, "CORE_DEPARTMENT"], [/\bgroup\b/g, "AMBIGUOUS_GROUP"]] as const) {
    clean = clean.replace(pattern, () => { found.add(scope); return " "; });
  }
  return [...found];
}

export function periodsIn(text: string): string[] {
  const clean = normalizeFinancialText(text).replace(/\bcurrent\s+and\s+(previous|prior|last)\s+(?:financial\s+)?(year|period)s?\b/g,
    "current financial year and $1 financial year");
  return [...new Set([
    ...Array.from(clean.matchAll(years), match => match[1] + "-" + match[2].slice(-2)),
    ...Array.from(clean.matchAll(yearEnd), match => "ended " + match[1]),
    ...Array.from(clean.matchAll(relative), match => (match[1] === "current" ? "current" : "previous") + " financial year"),
  ])];
}

export function indicatesRestatement(text: string) {
  return normalizeFinancialText(text).match(restatement) !== null;
}

const metric = /\b(?:expenditures?|spend(?:ing)?|outturn|revenue|expenses?|assets?|liabilit(?:y|ies)|income|costs?|balances?|tax(?:ation)?|receipts?|payments?|budgets?|profit|loss|cash|investment|debt|funding|grants?|turnover|dividends?|appropriations?|pensions?|sales|gdp|gross domestic product|financial results)\b/;
const qualifier = /\b(before|after)\s+tax(?:ation)?\b/g;

export function subjectTerms(text: string) {
  const expanded = normalizeFinancialText(text).replace(/\b[a-z]+\b/g, word =>
    Object.hasOwn(financialKeywordAliases, word) ? financialKeywordAliases[word]! : word)
    .replace(/\b(?:grew|grows|grown)\b/g, "growth").replace(/\b(?:spend|spent)\b/g, "spending");
  return (expanded.match(/[\p{L}]+/gu) ?? []).filter(word => !questionWords.has(word)).map(word =>
    word.length < 5 ? word : word.replace(/ies$/, "y").replace(/(?<!s)s$/, ""));
}

function topicText(text: string) {
  return text.replace(/"[^"]+"/g, match => match.slice(1, -1))
    .replace(years, " ").replace(yearEnd, " ").replace(relative, " ").replace(pages, " ")
    .replace(group, " ").replace(coreAndAgencies, " ").replace(core, " ").replace(/\bgroup\b/g, " ")
    .replace(restatement, " ").replace(/(?:£|\$|€)\s*(?:'?\s*(?:bn|m|000s?)\b)?/g, " ");
}

function intentFor(text: string): QueryKind {
  if (/\b(?:define|definition|what (?:is|are|does) (?:the )?.+ mean|meaning of)\b/.test(text)) return "definition";
  if (/\b(?:deadline|due date|instructions?|superseded|approv(?:e|ed|al)|email thread|latest email)\b/.test(text)) return "email";
  if (/\b(?:audit|auditor)\b/.test(text)) return "audit";
  if (/\b(?:chart|graphic|figure\s+\d+)\b/.test(text) && !/\b(?:exact|statement|ledger)\b/.test(text)) return "chart";
  if (/\b(?:ratio|times covered)\b/.test(text)) return "ratio";
  if (/\b(?:percentage|percent|cpi|inflation|(?:gdp|gross domestic product)(?: per capita)? growth|growth rate)\b|%/.test(text)) return "percentage";
  if (/^what (?:is|are)\b/.test(text) && !periodsIn(text).length && !/\b(?:amount|value|balance|total for)\b/.test(text)) return "definition";
  if (metric.test(text) || /[£$€]/.test(text)) return "amount";
  if (/\b(?:how many|calculate|numeric(?:al)?|how much)\b/.test(text)) return "numeric";
  return "general";
}

export function analyzeFinancialQuery(originalQuery: string) {
  if (typeof originalQuery !== "string" || !/[\p{L}\p{N}]/u.test(originalQuery)) throw new Error("Supply a nonempty evidence query");
  const parsed = parseKeywordQuery(originalQuery);
  const text = normalizeFinancialText(originalQuery);
  const periods = periodsIn(text);
  const scopes = scopeLabelsIn(text);
  const hasRestatement = indicatesRestatement(text);
  const parts = text.replace(coreAndAgencies, match => match.replace(/\band\b/g, "&"))
    .replace(/"[^"]*"/g, phrase => phrase.replace(/\band\b/g, "\u0001"));
  const clauses = parts.split(/[;?]\s*|\s+(?:and|as well as)\s+(?=(?:the\s+)?[a-z])/g)
    .map(part => part.replace(/\u0001/g, "and")).filter(part => subjectTerms(topicText(part)).length);
  // Split conjunctions only when each clause has its own recognizable subject.
  const topicClauses = clauses.length > 1 && clauses.every(part =>
    metric.test(part) || ["email", "audit", "percentage", "ratio", "chart"].includes(intentFor(part)) ||
    /\b(?:key audit matters|approval)\b/.test(part)) ? clauses : [text];
  const pageRanges = Array.from(text.matchAll(pages), match => ({
    first: Number(match[1]), last: Number(match[2] ?? match[1]),
  }));
  const topics = topicClauses.map((clause, index) => {
    const localPeriods = periodsIn(clause);
    const localScopes = scopeLabelsIn(clause);
    const kind = intentFor(clause);
    const subject = topicText(clause);
    // Search text keeps the original terminology, while subject matching uses normalized terms.
    const metricQuery = (subject.match(/[\p{L}][\p{L}\d-]*/gu) ?? []).filter(word => !questionWords.has(word)).join(" ");
    const yearPattern = "(?:19|20)\\d{2}\\s*[-/]\\s*(?:\\d{4}|\\d{2})\\b";
    const explicitRestatements = [...clause.matchAll(new RegExp("\\brestated\\s+(" + yearPattern +
      ")|(" + yearPattern + ")\\s*\\(restated\\)", "g"))].flatMap(match => periodsIn(match[1] ?? match[2]));
    return {
      id: index + 1, clause, metricQuery, kind, terms: [...new Set(subjectTerms(subject))],
      phrases: parsed.phrases.filter(phrase => clause.includes(phrase)),
      qualifiers: Array.from(clause.matchAll(qualifier), match => match[1] + " tax"),
      perCapita: /\bper capita\b/.test(clause),
      periods: localPeriods.length ? localPeriods : periods,
      scopes: localScopes.length ? localScopes : scopes,
      restatement: indicatesRestatement(clause) || hasRestatement && !topicClauses.some(indicatesRestatement),
      explicitRestatements,
    };
  });
  const requirements = topics.flatMap(topic => (topic.periods.length ? topic.periods : [null]).flatMap(period =>
    (topic.scopes.length ? topic.scopes : [null]).map(scope => {
      const earlier = [...topic.periods].filter(value => /^\d/.test(value)).sort()[0];
      const restated = topic.restatement && (topic.explicitRestatements.length
        ? period !== null && topic.explicitRestatements.includes(period)
        : topic.periods.length <= 1 || period === "previous financial year" ||
          (period === earlier && !topic.periods.includes("previous financial year")));
      return { id: [topic.id, period ?? "", scope ?? ""].join("|"), topicId: topic.id, period, scope, restated };
    })));
  return {
    originalQuery, topics, requirements, pageRanges, periods, scopes, hasRestatement,
    comparison: periods.length > 1 || /\b(?:compare|comparison|versus|vs|year over year|year-on-year)\b/.test(text),
    arithmetic: /\b(?:calculate|compute|sum|subtract|difference|how much (?:more|less)|by how much|percentage change|year-on-year change|growth rate between)\b/.test(text),
    exact: /\b(?:exact|ledger|as stated|financial statement)\b/.test(text),
    units: parsed.units.map(unit => ({ currency: unit.currency, scale: unit.scale, label: unit.label })),
  };
}

export type FinancialQueryIntent = ReturnType<typeof analyzeFinancialQuery>;
export type EvidenceRequirement = FinancialQueryIntent["requirements"][number];

export function decomposeFinancialQuery(intent: FinancialQueryIntent, maxAdditional: number) {
  if (!Number.isInteger(maxAdditional) || maxAdditional < 0 || maxAdditional > 8) throw new Error("Additional searches must be from 0 to 8");
  if (intent.requirements.length <= 1 && intent.topics.length <= 1) return [];
  const queries = new Set<string>();
  const add = (words: (string | null)[]) => {
    const query = words.filter(Boolean).join(" ");
    if (query && normalizeFinancialText(query) !== normalizeFinancialText(intent.originalQuery) && queries.size < maxAdditional) queries.add(query);
  };
  const variants = intent.topics.filter(topic => topic.metricQuery).map(topic => {
    const candidates: (string | null)[][] = [[topic.metricQuery]];
    const requested = intent.requirements.filter(requirement => requirement.topicId === topic.id);
    const listedPeriods = [...topic.periods].sort((a, b) => {
      if (a === "current financial year" || b === "previous financial year") return -1;
      if (b === "current financial year" || a === "previous financial year") return 1;
      return b.localeCompare(a);
    });
    for (const period of listedPeriods) candidates.push([topic.metricQuery, period.replace(/^ended /, "year ended "), ...intent.units.map(unit => unit.label)]);
    for (const entry of [...requested].sort((a, b) => Number(b.restated) - Number(a.restated))) {
      candidates.push([topic.metricQuery, entry.scope && scopeNames[entry.scope], entry.period?.replace(/^ended /, "year ended ") ?? null,
        entry.restated ? "restated" : null, ...intent.units.map(unit => unit.label)]);
    }
    return candidates;
  });
  for (let index = 0; index < Math.max(0, ...variants.map(group => group.length)); index++) {
    for (const group of variants) if (group[index]) add(group[index]);
  }
  return [...queries];
}
