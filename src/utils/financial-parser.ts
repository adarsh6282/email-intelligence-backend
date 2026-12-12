import Decimal from "decimal.js";

const PreciseDecimal = Decimal.clone({
  precision: 100,
});

const SCALE_MAP: Record<string, string> = {
  k: "1000",
  thousand: "1000",
  thousands: "1000",
  "000": "1000",
  "000s": "1000",

  m: "1000000",
  million: "1000000",
  millions: "1000000",

  bn: "1000000000",
  billion: "1000000000",
  billions: "1000000000",
};

export interface ParsedFinancialValue {
  kind: "NUMERIC" | "MISSING" | "NON_NUMERIC";

  numericValue: string | null;
  scaledValue: string | null;

  currency: string | null;
  scale: string | null;

  isPercentage: boolean;

  reviewReasons: string[];
}

export function parseFinancialValue(
  rawValue: string,
  context: string[] = []
): ParsedFinancialValue {

  const result: ParsedFinancialValue = {
    kind: "NON_NUMERIC",

    numericValue: null,
    scaledValue: null,

    currency: null,
    scale: null,

    isPercentage: false,

    reviewReasons: [],
  };

  let value = rawValue
    .replace(/\u00A0|\u202F/g, " ")
    .replace(/\u2212/g, "-")
    .trim();

  // 1. Missing values

  if (
    ["", "-", "—", "–", "n/a", "nil"].includes(
      value.toLowerCase()
    )
  ) {
    result.kind = "MISSING";

    result.reviewReasons.push(
      "Missing or unspecified value"
    );

    return result;
  }

  // 2. Parentheses indicate negative amounts

  let negative = false;

  if (
    value.startsWith("(") &&
    value.endsWith(")")
  ) {
    negative = true;

    value = value.slice(1, -1).trim();
  }

  // 3. Strict numeric recognition

  const match = value.match(
    /^([+-]?)\s*(GBP|USD|EUR|£|€|\$)?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|bn|m|k|thousands?|millions?|billions?)?$/i
  );

  if (!match) {
    result.reviewReasons.push(
      "Unsupported or ambiguous numeric format"
    );

    return result;
  }

  const sign = match[1] ?? "";
  const currencyToken = match[2] ?? "";
  const numberText = match[3]!;
  const suffix = (match[4] ?? "").toLowerCase();

  if (negative && sign) {
    result.reviewReasons.push(
      "Conflicting numeric signs"
    );

    return result;
  }

  if (sign === "-") {
    negative = true;
  }

  const digits = numberText.replace(/,/g, "");

  if (digits.length > 60) {
    throw new Error("Numeric value exceeds limit");
  }

  let decimal = new PreciseDecimal(digits);

  if (negative) {
    decimal = decimal.negated();
  }

  result.kind = "NUMERIC";
  result.numericValue = decimal.toFixed();

  // 4. Identify currencies from value and headers

  const currencies = new Set<string>();

  const contextText = context.join(" | ");

  const currencyText =
    `${currencyToken} ${contextText}`;

  if (/£|\bGBP\b/i.test(currencyText)) {
    currencies.add("GBP");
  }

  if (/€|\bEUR\b/i.test(currencyText)) {
    currencies.add("EUR");
  }

  if (/\bUSD\b/i.test(currencyText)) {
    currencies.add("USD");
  }

  if (
    currencyText.includes("$") &&
    !currencies.has("USD")
  ) {
    result.reviewReasons.push(
      "Ambiguous dollar currency"
    );
  }

  if (currencies.size === 1) {
    result.currency = [...currencies][0]!;
  }

  if (currencies.size > 1) {
    result.reviewReasons.push(
      "Conflicting currencies"
    );
  }

  // 5. Detect percentages

  result.isPercentage =
    suffix === "%" ||
    /%|\bpercent(?:age)?\b/i.test(contextText);

  if (
    result.isPercentage &&
    result.currency
  ) {
    result.reviewReasons.push(
      "Conflicting currency and percentage units"
    );
  }

  // 6. Identify scale

  const scales = new Set<string>();

  const suffixScale = SCALE_MAP[suffix];

  if (suffixScale) {
    scales.add(suffixScale);
  }

  const scaleMatches = contextText.match(
    /\b(?:thousands?|millions?|billions?|bn)\b/gi
  ) ?? [];

  for (const token of scaleMatches) {
    const scale = SCALE_MAP[token.toLowerCase()];

    if (scale) {
      scales.add(scale);
    }
  }

  // Handles £m, £bn, £000, GBP million, etc.

  const currencyScaleMatches =
    contextText.matchAll(
      /(?:£|€|\$|GBP|USD|EUR)\s*['’]?\s*(000s?|k|m|bn|thousands?|millions?|billions?)\b/gi
    );

  for (const match of currencyScaleMatches) {
    const scale = SCALE_MAP[
      match[1]!.toLowerCase()
    ];

    if (scale) {
      scales.add(scale);
    }
  }

  if (scales.size > 1) {
    result.reviewReasons.push(
      "Conflicting unit scales"
    );
  }

  if (scales.size === 1) {
    result.scale = [...scales][0]!;
  }

  if (
    result.isPercentage &&
    result.scale !== null
  ) {
    result.reviewReasons.push(
      "Conflicting percentage and scale"
    );
  }

  // 7. Default monetary scale is only a candidate

  if (
    result.currency &&
    !result.isPercentage &&
    scales.size === 0
  ) {
    result.scale = "1";

    if (!currencyToken) {
      result.reviewReasons.push(
        "Unit scale assumed to be one"
      );
    }
  }

  // 8. Calculate scaled candidate

  if (
    result.scale &&
    !result.isPercentage &&
    result.reviewReasons.length === 0
  ) {
    result.scaledValue = decimal
      .times(result.scale)
      .toFixed();
  }

  if (
    !result.currency &&
    !result.isPercentage
  ) {
    result.reviewReasons.push(
      "Currency or measurement unit unresolved"
    );
  }

  return result;
}