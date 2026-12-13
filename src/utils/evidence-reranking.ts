import type { evidenceRerankingConfig } from "../config/evidence-reranking";
import type { HybridSearchService } from "../services/hybrid-search.service";
import {
  indicatesRestatement, normalizeFinancialText, periodsIn, scopeLabelsIn, subjectTerms,
  type EvidenceRequirement, type FinancialQueryIntent, type QueryKind,
} from "./financial-query-analysis";
import {
  alignedHeadingLabel, linkedSources, narrativeValue, sourceAssociation, sourceTextRange,
  type EvidenceMeasurement as Measurement, type EvidenceValue as Value, type NumericAssociation, type SourceUnitLookup,
} from "./numeric-evidence";

type HybridResult = Awaited<ReturnType<HybridSearchService["search"]>>;
export type HybridEvidenceHit = HybridResult["results"][number];
type FinancialCell = HybridEvidenceHit["financialEvidence"][number];
type Topic = FinancialQueryIntent["topics"][number];
type Alignment = "EXACT" | "POSSIBLE" | "MISMATCH" | "UNRESOLVED" | "NOT_REQUESTED";
interface EvidenceSpan {
  text: string;
  labels: string;
  value: Value | null;
  periods: string[];
  scopes: ReturnType<typeof scopeLabelsIn>;
  restated: boolean;
  question: boolean;
  sourceIds: string[];
  recordId?: string;
  approximate: boolean;
  association: NumericAssociation | null;
  associationIssue?: string;
}

export interface EvidenceCandidate {
  hit: HybridEvidenceHit;
  originalHybridRank: number | null;
  retrievalQueries: string[];
}

function cellValue(cell: FinancialCell): Value | null {
  if (!cell.rawValue || !/\d/.test(cell.rawValue) || cell.status === "MISSING") return null;
  const type = cell.measurementType;
  const labelled = narrativeValue(cell.rawValue);
  if (type === "PERCENTAGE" || cell.isPercentage) return { original: cell.rawValue, measurement: "percentage" };
  if (type === "RATIO") return { original: cell.rawValue, measurement: "ratio" };
  if ((type === "MONETARY" || type === "RANGE" || type === "COMPOUND_RANGE" || type === "COMPOUND_AMOUNT") && (cell.currency || labelled?.currency)) {
    return { original: cell.rawValue, measurement: "amount", currency: cell.currency ?? labelled?.currency, scale: cell.scale ?? labelled?.scale };
  }
  if (type === "NUMBER" || type === "NUMERIC" || type === "COUNT" || type === "RANGE") return { original: cell.rawValue, measurement: "numeric" };
  return null;
}

function spansFor(hit: HybridEvidenceHit, lookup: SourceUnitLookup): EvidenceSpan[] {
  const references = linkedSources(hit.sourceUnitIds, hit.pageNumbers, lookup);
  const spans: EvidenceSpan[] = hit.financialEvidence.map(cell => {
    const headers = [...(cell.rowHeaders ?? []), ...(cell.columnHeaders ?? [])];
    const labels = headers.join(" ");
    const column = (cell.columnHeaders ?? []).join(" ");
    const value = cellValue(cell);
    const source = references.find(ref => ref.id === cell.sourceUnitId && ref.type === "TABLE_CELL" && ref.rawText === cell.rawValue);
    return {
      text: labels, labels, value, association: value && source ? sourceAssociation("FINANCIAL_CELL", source, value.original, value.original) : null,
      periods: periodsIn(column).length ? periodsIn(column) : periodsIn(labels),
      scopes: scopeLabelsIn(column).length ? scopeLabelsIn(column) : scopeLabelsIn(labels),
      restated: indicatesRestatement(labels),
      question: false, recordId: cell.sourceUnitId, approximate: false,
      sourceIds: [...new Set([cell.sourceUnitId, ...(cell.headerUnitIds ?? []), ...(cell.contextUnitIds ?? [])]
        .filter((id): id is string => !!id))],
    };
  });
  const titlePrefix = /^\s*(?:section|table title|caption|chart caption|financial summary):\s*/i;
  // Rendered row summaries may mix several cells. Only standalone titles can supplement V6 cells.
  const lines = spans.length ? hit.content.split(/\r?\n/).filter(line => titlePrefix.test(line)).join("\n") : hit.content;
  const sources = lines.split(/\r?\n|;\s*|,\s+(?:and|or)\s+|(?<=[!?])\s+|(?<=\.)\s+(?=[A-Z])|\s+(?:whereas|whilst|while|but|however)\s+|\s+and\s+(?=(?!agencies\b|departmental agencies\b)(?:[\p{L}-]+\s+){1,4}(?:was|were|is|are|totalled|amounted)\b)/iu);
  const approximate = hit.type === "CHART" || hit.evidence?.approximate === true;
  const narrative: EvidenceSpan[] = sources.filter(text => text.trim()).map(text => {
    const labels = text.replace(titlePrefix, "");
    const value = narrativeValue(labels);
    const association = value ? references
      .map(unit => sourceAssociation("SOURCE_TEXT", unit, labels, value.original)).find(match => match !== null) ?? null : null;
    return {
      text, labels, value, association, periods: periodsIn(labels), scopes: scopeLabelsIn(labels),
      restated: indicatesRestatement(labels),
      question: /\?/.test(labels) || /^\s*(?:q\d+[.:]\s*)?(?:what|which|when|where|who|why|how|is|are|can|could|has|have|compare|report|provide|find|calculate|explain)\b/i.test(labels) ||
        /^\s*q\d+[.:]/i.test(labels),
      approximate, sourceIds: association?.sourceUnitId ? [association.sourceUnitId] : hit.sourceUnitIds,
    };
  });
  // A numeric-only heading can be associated with its first body label when the
  // original SourceUnits independently confirm the text and tight layout.
  const [heading, label] = narrative;
  if (heading?.value && label && titlePrefix.test(heading.text) && heading.labels.trim() === heading.value.original &&
      !label.value && !label.question && /^[\p{L}][\p{L}\s&/'’-]{2,100}$/u.test(label.labels.trim()) &&
      !/\b(?:was|were|is|are|has|have|reported|shows?|means|defined)\b/i.test(label.labels)) {
    const literal = heading.value.original;
    const pairs = references.flatMap(amountSource => {
      const association = amountSource.rawText?.trim() === literal
        ? sourceAssociation("ALIGNED_HEADING_LABEL", amountSource, literal, literal) : null;
      return association ? references.filter(labelSource => labelSource.rawText?.trim().replace(/\s+/g, " ") ===
        label.labels.trim().replace(/\s+/g, " ") && alignedHeadingLabel(amountSource, labelSource))
        .map(labelSource => ({ ...association, labelSourceUnitId: labelSource.id })) : [];
    });
    const association = pairs.length === 1 ? pairs[0] : null;
    narrative.push({
      ...label, text: heading.text + "\n" + label.text, value: heading.value, association,
      sourceIds: association ? [association.sourceUnitId, association.labelSourceUnitId] : hit.sourceUnitIds,
      associationIssue: "UNCONFIRMED_HEADING_LABEL_LAYOUT",
    });
  }
  if (hit.type === "CHART") {
    const chartLabel = sources.filter(text => /^(?:chart caption|extracted headers):/i.test(text)).join(" ");
    for (const row of narrative.filter(span => /^chart row/i.test(span.text))) {
      const text = chartLabel + " " + row.text;
      const numbers = row.text.replace(/^chart row \d+:\s*/i, "").trim();
      // One numeric cell can be associated with a chart label; multi-column readings need review.
      const value = /^[+-]?\d[\d,.]*%?$/.test(numbers)
        ? { original: numbers, measurement: numbers.endsWith("%") ? "percentage" as const : "numeric" as const }
        : row.value;
      const rowStart = hit.content.indexOf(row.text);
      const offset = value && rowStart >= 0 ? sourceTextRange(row.text, value.original) : null;
      const association: NumericAssociation | null = hit.visualExtractionId && offset ? {
        kind: "VISUAL_ESTIMATE", sourceUnitId: null, visualExtractionId: hit.visualExtractionId,
        start: rowStart + offset.start, end: rowStart + offset.end, offsetIn: "CHUNK_CONTENT",
      } : null;
      if (value) narrative.push({ ...row, text, labels: text, periods: periodsIn(text), scopes: scopeLabelsIn(text), value, association });
    }
  }
  return [...spans, ...narrative];
}

function align<T>(requested: T | null, labels: T[], possible: (value: T) => boolean = () => false): Alignment {
  if (requested === null) return "NOT_REQUESTED";
  if (labels.length === 1 && labels[0] === requested) return "EXACT";
  if (labels.includes(requested) || labels.some(possible)) return "POSSIBLE";
  return labels.length ? "MISMATCH" : "UNRESOLVED";
}

function subjectAlignment(topic: Topic, text: string) {
  const terms = subjectTerms(text);
  const phrase = terms.join(" ");
  const genericDeadline = topic.kind === "email" && /\b(?:deadline|due date)\b/.test(topic.clause);
  const requested = topic.kind === "email"
    ? topic.terms.filter(term => !["email", "final", "latest", "current", "internal", "thread",
      ...(genericDeadline ? ["deadline", "due", "date"] : [])].includes(term))
    : topic.kind === "audit" && /\bopinion\b/.test(topic.clause)
      ? topic.terms.filter(term => term !== "audit" && term !== "auditor")
      : topic.terms;
  const present = requested.filter(term => terms.includes(term));
  const anchor = requested.length > 0 ? present.length === requested.length :
    genericDeadline && /\b(?:deadline|due|by|no later than)\b/i.test(text);
  const exact = anchor &&
    topic.phrases.every(value => (" " + phrase + " ").includes(" " + subjectTerms(value).join(" ") + " ")) &&
    topic.qualifiers.every(value => new RegExp("\\b" + value + "(?:ation)?\\b", "i").test(text)) &&
    (topic.perCapita || !/\b(?:gdp|gross domestic product)\s+per capita\b/i.test(text) || !requested.includes("domestic"));
  return { exact, phrase: exact && requested.length > 0 && (" " + phrase + " ").includes(" " + requested.join(" ") + " "),
    affinity: requested.length ? present.length / requested.length : Number(anchor), matchedTerms: present };
}

function numericKind(kind: QueryKind): Measurement | null {
  return kind === "amount" || kind === "percentage" || kind === "ratio" || kind === "numeric" ? kind : null;
}

function nonnumericEvidence(topic: Topic, span: EvidenceSpan, hit: HybridEvidenceHit) {
  const text = normalizeFinancialText(span.text);
  switch (topic.kind) {
    case "definition": return hit.type === "NARRATIVE" &&
      /\b(?:is|are|means?|refers? to|referred to as|defined as|represents?|consists? of)\b/.test(text);
    case "email": {
      if (hit.type !== "EMAIL") return false;
      if (/\b(?:deadline|due date)\b/.test(topic.clause)) {
        return /\b(?:deadline|due|by|no later than)\b/.test(text) &&
          /\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}:\d{2}|\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)|\d{4}-\d{2}-\d{2})\b/.test(text) &&
          (!/\b(?:final|latest|current)\b/.test(topic.clause) || hit.evidence?.authority === "current-message");
      }
      if (/\b(?:approval|approved)\b/.test(topic.clause)) return /\b(?:approved|approval|pending approval|signed off)\b/.test(text) &&
        /\b(?:is|are|remains?|has (?:not )?been|approved by|we approve|i approve)\b/.test(text);
      return /\b(?:please|must|should|instead|supersed\w*|replac\w*|use|send|submit|prepare)\b/.test(text);
    }
    case "audit": return hit.type !== "EMAIL" &&
      (/\bopinion\b/.test(topic.clause) ? /\b(?:in my opinion|in our opinion|true and fair|unqualified|qualified|adverse|disclaimer)\b/.test(text)
        : /\b(?:audit matter|significant risk|audit response)\b/.test(text) && /\b(?:was|were|we|scope|risk|procedures?)\b/.test(text));
    case "chart": return hit.type === "CHART" && span.value !== null;
    default: return hit.type !== "EMAIL" && !/^section:/i.test(span.text) && /\b(?:is|are|was|were|has|shows?|reports?)\b/.test(text);
  }
}

function matchRequirement(intent: FinancialQueryIntent, topic: Topic, requirement: EvidenceRequirement, hit: HybridEvidenceHit, span: EvidenceSpan) {
  const subject = subjectAlignment(topic, span.labels);
  const desired = requirement.period ?? "";
  const period = align(requirement.period, span.periods, value =>
    value.startsWith("ended ") && /^\d{4}-\d{2}$/.test(desired) && value.slice(-2) === desired.slice(-2) ||
    desired.endsWith(" financial year") && /^\d/.test(value));
  const scope = align(requirement.scope, span.scopes, value => value === "AMBIGUOUS_GROUP" && requirement.scope === "DEPARTMENTAL_GROUP");
  const restatement: Alignment = !requirement.restated ? "NOT_REQUESTED" : span.restated ? "EXACT" : "UNRESOLVED";
  const page = !intent.pageRanges.length || hit.pageNumbers.some(number =>
    intent.pageRanges.some(range => number >= range.first && number <= range.last));
  const numeric = numericKind(topic.kind);
  const value = span.value;
  const measurement = numeric !== null && !!value && (numeric === value.measurement || numeric === "numeric");
  const tokenClause = value && span.association?.kind === "SOURCE_TEXT"
    ? span.labels.split(/,\s+|\s+[—–]\s+|\s+(?:showing|indicating|which (?:showed|found))\s+/iu)
      .find(clause => sourceTextRange(clause, value.original)) : null;
  const metricAssociation = !tokenClause || subjectAlignment(topic, tokenClause).exact;
  const unit = !intent.units.length || !!value && intent.units.some(request => value.currency === request.currency && value.scale === request.scale);
  const needsNumericSource = numeric !== null || topic.kind === "chart";
  const kindMatches = numeric ? measurement && unit && hit.type !== "EMAIL" : nonnumericEvidence(topic, span, hit);
  const questionEcho = span.question && subject.exact;
  const definition = /\b(?:is defined as|means|refers to|referred to as|is a measure of)\b/i.test(span.text);
  const exactOrUnrequested = (alignment: Alignment) => alignment === "EXACT" || alignment === "NOT_REQUESTED";
  const rejectionReasons = [
    !subject.exact && "SUBJECT_NOT_ESTABLISHED",
    !page && "REQUESTED_PAGE_MISMATCH",
    span.question && "QUESTION_OR_REQUEST",
    needsNumericSource && !value && "NO_LINKED_NUMERIC_TOKEN",
    needsNumericSource && !!value && !span.association && (span.associationIssue ?? "NUMERIC_TEXT_NOT_FOUND_IN_LINKED_SOURCE"),
    needsNumericSource && !!value && !metricAssociation && "NUMERIC_TOKEN_NOT_ASSOCIATED_WITH_METRIC",
    numeric !== null && !!value && !measurement && "MEASUREMENT_MISMATCH",
    needsNumericSource && !unit && "REQUESTED_UNIT_MISMATCH",
    needsNumericSource && value?.measurement === "amount" && (!value.currency || !value.scale) && "CURRENCY_OR_SCALE_UNRESOLVED",
    !!numeric && definition && "DEFINITION_NOT_AMOUNT",
    span.approximate && intent.exact && "APPROXIMATE_VISUAL_VALUE",
    !exactOrUnrequested(period) && "REQUESTED_PERIOD_NOT_ESTABLISHED",
    !exactOrUnrequested(scope) && (scope === "POSSIBLE" ? "SCOPE_NEEDS_EXPLICIT_LINKED_HEADER" : "REQUESTED_SCOPE_NOT_ESTABLISHED"),
    !exactOrUnrequested(restatement) && "RESTATEMENT_NOT_ESTABLISHED",
    !kindMatches && !needsNumericSource && "NO_ANSWER_BEARING_ASSERTION",
    needsNumericSource && hit.type === "EMAIL" && "EMAIL_DOES_NOT_ESTABLISH_DOCUMENT_AMOUNT",
  ].filter((reason): reason is string => typeof reason === "string");
  const potential = kindMatches && !rejectionReasons.length;
  return {
    requirementId: requirement.id, subject, period, scope, restatement, page, unit, measurement, questionEcho, potential,
    value, association: span.association, metricAssociation, rejectionReasons, approximate: span.approximate, sourceIds: span.sourceIds,
    financialSourceId: span.recordId ?? null,
    excerpt: span.text.trim().slice(0, 300), evidenceText: span.labels.trim(),
    observedPeriods: span.periods, observedScopes: span.scopes,
  };
}

export type EvidenceMatch = ReturnType<typeof matchRequirement>;

function rate(match: EvidenceMatch) {
  return (match.potential ? 100 : 0) + (match.subject.exact ? 10 : match.subject.affinity) +
    Number(match.measurement) + Number(!!match.association) + 2 * Number(match.period === "EXACT") + Number(match.scope === "EXACT") +
    Number(match.restatement === "EXACT") - Number(match.questionEcho);
}

export function scoreEvidence(candidate: EvidenceCandidate, intent: FinancialQueryIntent,
  weights: ReturnType<typeof evidenceRerankingConfig>["weights"], lookup: SourceUnitLookup) {
  const { hit } = candidate;
  const spans = spansFor(hit, lookup);
  const matches = intent.requirements.flatMap(requirement => {
    const topic = intent.topics.find(topic => topic.id === requirement.topicId)!;
    const scored = spans.map(span => matchRequirement(intent, topic, requirement, hit, span)).sort((a, b) => rate(b) - rate(a));
    const potential = scored.filter(match => match.potential);
    return potential.length ? potential : scored.slice(0, 1);
  });
  const best = [...matches].sort((a, b) => rate(b) - rate(a))[0];
  const potential = matches.some(match => match.potential);
  const questionOnly = !potential && matches.some(match => match.questionEcho) &&
    !matches.some(match => match.subject.exact && !match.questionEcho);
  const relevant = matches.some(match => match.subject.exact && match.page && !match.questionEcho);
  const constraints = best ? [best.period, best.scope, best.restatement] : [];
  const contributions = {
    rrf: candidate.originalHybridRank === null ? 0 : hit.rrfScore * weights.rrf,
    subject: (best?.subject.affinity ?? 0) * weights.subject,
    exactPhrase: best?.subject.phrase && !questionOnly ? weights.phrase : 0,
    year: best?.period === "EXACT" ? weights.period : 0,
    scope: best?.scope === "EXACT" ? weights.scope : 0,
    restatement: best?.restatement === "EXACT" ? weights.restatement : 0,
    measurement: best?.subject.exact && best.measurement && best.association && best.metricAssociation ? weights.measurement : 0,
    answerBearing: potential ? weights.answerBearing : 0,
    context: relevant ? weights.context : 0,
    provenance: relevant && (hit.sourceUnitIds.length || hit.threadSegmentId || hit.visualExtractionId) ? weights.provenance : 0,
    source: potential && (hit.type === "TABLE" || hit.type === "EMAIL") ? weights.source : 0,
    mismatch: (constraints.filter(value => value === "MISMATCH").length + Number(best?.page === false)) * weights.mismatch,
    questionEcho: questionOnly ? weights.questionEcho : 0,
  };
  return {
    ...candidate, matches, contributions, relevant, questionOnly, potentialAnswerBearing: potential,
    classification: potential ? "POTENTIAL_ANSWER_EVIDENCE" as const : questionOnly ? "QUESTION_REPETITION" as const :
      relevant ? "SUPPORTING_CONTEXT" as const : "NO_ESTABLISHED_SUBJECT" as const,
    score: Object.values(contributions).reduce((sum, value) => sum + value, 0),
    reviewReasons: [...new Set([...hit.financialEvidence.flatMap(cell => cell.reviewReasons ?? []),
      ...(Array.isArray(hit.evidence?.reviewReasons) ? hit.evidence.reviewReasons.filter((reason: unknown): reason is string => typeof reason === "string") : [])])],
    verifiedCalculationInput: false as const,
  };
}
