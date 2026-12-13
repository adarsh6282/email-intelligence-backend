import { parseFinancialValue } from "./financial-parser";

export interface NumericSourceUnit {
  id: string;
  batchId: string;
  parentSourceKey: string | null;
  type: string;
  label: string;
  rawText: string | null;
  pageNumbers: number[];
  provenanceJson: string;
}

export type SourceUnitLookup = (id: string) => NumericSourceUnit | undefined;
export type EvidenceMeasurement = "amount" | "percentage" | "ratio" | "numeric";

export interface EvidenceValue {
  original: string;
  measurement: EvidenceMeasurement;
  currency?: string | null;
  scale?: string | null;
  numericValue?: string | null;
}

export interface NumericAssociation {
  kind: "SOURCE_TEXT" | "ALIGNED_HEADING_LABEL" | "FINANCIAL_CELL" | "VISUAL_ESTIMATE";
  sourceUnitId: string | null;
  labelSourceUnitId?: string;
  visualExtractionId?: string;
  start: number;
  end: number;
  offsetIn: "SOURCE_UNIT_RAW_TEXT" | "CHUNK_CONTENT";
}

const currency = String.raw`(?:£|\$|€|\b(?:GBP|USD|EUR)\b)`;
const number = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const magnitude = String.raw`(?:billions?|millions?|thousands?|bn|mn|m|k)`;
const monetary = String.raw`(?:[+\-−]\s*)?${currency}\s*(?:[+\-−]\s*)?${number}(?:\s*${magnitude})?(?!\s*%)`;
const percent = String.raw`[+\-−]?${number}\s*(?:%|per\s+cent\b|percent\b)`;
const measured = new RegExp(String.raw`(?<![\p{L}\d.,£$€])(?:\(\s*(?:${monetary}|${percent})\s*\)|${monetary}|${percent})(?![\p{L}\d]|[.,-]\d)`, "giu");

/** Parse measured tokens only. A standalone year, page or note number has no unit. */
export function narrativeValue(text: string): EvidenceValue | null {
  const values: EvidenceValue[] = [];
  for (const match of text.matchAll(measured)) {
    const original = match[0];
    if (original.replace(/\D/g, "").length > 58) continue;
    if (!original.startsWith("(") && /\(\s*$/.test(text.slice(0, match.index))) continue;
    const isPercent = /%|per\s*cent\b/i.test(original);
    if (isPercent && new RegExp(String.raw`${currency}\s*$`, "iu").test(text.slice(0, match.index))) continue;
    const normalized = original.replace(/per\s*cent\b/i, "%").replace(/(\d)\s*mn\b/i, "$1m")
      .replace(new RegExp(String.raw`(${currency})\s*([+\-−])\s*`, "iu"), "$2$1");
    const parsed = parseFinancialValue(normalized);
    if (parsed.kind !== "NUMERIC") continue;
    if (!isPercent && !parsed.currency && !original.includes("$")) continue;
    values.push({ original, measurement: isPercent ? "percentage" : "amount", currency: parsed.currency,
      scale: parsed.scale, numericValue: parsed.numericValue });
  }
  for (const match of text.matchAll(/\b\d+(?:\.\d+)?\s*(?::\s*\d+(?:\.\d+)?|×|\bx\b)/gi)) {
    // Clock times are not ratios.
    if (match[0].includes(":") && !/\bratio\b/i.test(text)) continue;
    values.push({ original: match[0], measurement: "ratio" });
  }
  if (!values.length) {
    const count = text.match(/\b(?:numbered|count(?:ed)?|number (?:was|is))\s+(\d[\d,]*)(?![\d.,%/-])/i);
    if (count && !/^(?:19|20)\d{2}$/.test(count[1])) values.push({ original: count[1], measurement: "numeric" });
  }
  return values.length === 1 ? values[0] : null;
}

export function sourceTextRange(raw: string, excerpt: string) {
  const normalized = excerpt.trim();
  if (!normalized) return null;
  const pattern = normalized.split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const match = new RegExp(pattern, "u").exec(raw);
  if (!match) return null;
  return { start: match.index, end: match.index + match[0].length, text: match[0] };
}

export function linkedSources(ids: string[], pages: number[], lookup: SourceUnitLookup) {
  return ids.flatMap(id => {
    const source = lookup(id);
    return source?.id === id && source.pageNumbers.some(page => pages.includes(page)) ? [source] : [];
  });
}

export function sourceAssociation(kind: NumericAssociation["kind"], unit: NumericSourceUnit, excerpt: string, token: string) {
  if (!unit.rawText) return null;
  const span = sourceTextRange(unit.rawText, excerpt);
  const value = span && sourceTextRange(span.text, token);
  if (!span || !value) return null;
  return { kind, sourceUnitId: unit.id, start: span.start + value.start, end: span.start + value.end,
    offsetIn: "SOURCE_UNIT_RAW_TEXT" as const };
}

function box(source: NumericSourceUnit, page: number) {
  let provenance: unknown;
  try { provenance = JSON.parse(source.provenanceJson); } catch { return null; }
  if (!Array.isArray(provenance)) return null;
  const locations = provenance.filter(entry => entry?.page_no === page && entry.bbox);
  if (locations.length !== 1) return null;
  const { l, t, r, b, coord_origin } = locations[0].bbox;
  if (![l, t, r, b].every(Number.isFinite) || r <= l || !["TOPLEFT", "BOTTOMLEFT"].includes(coord_origin)) return null;
  const top = coord_origin === "TOPLEFT" ? t : -t;
  const bottom = coord_origin === "TOPLEFT" ? b : -b;
  return bottom > top ? { l, r, top, bottom, origin: coord_origin } : null;
}

export function alignedHeadingLabel(heading: NumericSourceUnit, label: NumericSourceUnit) {
  if (heading.id === label.id || heading.type !== "TEXT" || label.type !== "TEXT" ||
      !/heading|section_header|title/i.test(heading.label) || !heading.parentSourceKey ||
      heading.parentSourceKey !== label.parentSourceKey || heading.batchId !== label.batchId ||
      heading.pageNumbers.length !== 1 || label.pageNumbers.length !== 1 || heading.pageNumbers[0] !== label.pageNumbers[0]) {
    return false;
  }
  const a = box(heading, heading.pageNumbers[0]);
  const b = box(label, label.pageNumbers[0]);
  if (!a || !b || a.origin !== b.origin) return false;
  const gap = b.top - a.bottom;
  const overlap = Math.min(a.r, b.r) - Math.max(a.l, b.l);
  // Require a short gap and alignment within the same narrow visual column.
  return gap >= 0 && gap <= Math.min(24, a.bottom - a.top) &&
    overlap >= 0.75 * Math.min(a.r - a.l, b.r - b.l) &&
    Math.abs((a.r + a.l) - (b.r + b.l)) <= 0.5 * Math.max(a.r - a.l, b.r - b.l);
}
