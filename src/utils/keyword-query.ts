export type TextSearchConfig = "english" | "simple";
type LiteralKind = "scope" | "year" | "amount" | "note" | "phrase" | "row";

const stop = new Set(("a an and are about as at be by can did do does for from had has have how i in into is it " +
  "me of on or please show that the their these they this to was were what when where which who why with would").split(" "));
export const financialKeywordAliases: Readonly<Record<string, string>> = Object.freeze({
  gdp: "gross domestic product", cpi: "consumer price index", tme: "total managed expenditure",
  socne: "statement of comprehensive net expenditure", fy: "financial year",
});
const scopeTerms = ["departmental group", "core department", "core treasury"];
const money = { "£": "GBP", "$": "USD", "€": "EUR", gbp: "GBP", usd: "USD", eur: "EUR" } as const;
const scaleAliases: Record<string, { scale: string; tokens: string }> = {
  m: { scale: "1000000", tokens: "(m|mn|million|millions)" },
  bn: { scale: "1000000000", tokens: "(bn|billion|billions)" },
  "000": { scale: "1000", tokens: "(000|000s|k|thousand|thousands)" },
};
const normalize = (input: string) => input.normalize("NFKC").replace(/[‐‑‒–—−]/gu, "-").toLowerCase();
const currencyTokens: Record<string, string> = { GBP: "(£|gbp)", USD: "(\\$|usd)", EUR: "(€|eur)" };
const wordTerms = (value: string) => value.match(/[\p{L}\p{N}]+/gu) ?? [];

function numberPattern(raw: string) {
  const [integer, decimal] = raw.replaceAll(",", "").split(".");
  const fractional = (decimal ?? "").replace(/0+$/, "");
  // Match exact decimal value, allowing insignificant trailing zeros only.
  return integer + (fractional ? "\\." + fractional + "0*" : "(\\.0+)?");
}

export function parseKeywordQuery(query: string) {
  if (query.length > 512 || Buffer.byteLength(query, "utf8") > 1536) throw new Error("Keyword query exceeds the size limit");
  let text = normalize(query.trim()).replace(/[\u0000-\u001f\u007f]/gu, " ");
  const terms: { label: string; expression: string }[] = [];
  const required: { label: string; pattern: string; kind: LiteralKind }[] = [];
  const scopes = scopeTerms.filter(scope => new RegExp("\\b" + scope + "\\b").test(text));
  const years: string[] = [];
  const units: { currency: string; scale: string; label: string; pattern: string }[] = [];
  const add = (kind: LiteralKind, label: string, pattern: string) => required.push({ label, pattern, kind });
  // These qualifiers distinguish different rows of the same statement.
  for (const match of text.matchAll(/\b(before|after)\s+tax(?:ation)?\b/g)) {
    add("row", match[1] + " tax", "\\m" + match[1] + " +tax(ation)?\\M");
  }
  if (/\brestat(e|es|ed|ing|ements?)\b/.test(text)) {
    add("phrase", "restatement", "\\mrestat(e|es|ed|ing|ements?)\\M");
    text = text.replace(/\b(restat(?:e|es|ed|ing|ements?)|financial|figures?|previous|year)\b/g, " ");
  }
  if (/\brotated\b/.test(text)) add("phrase", "rotated", "\\mrotated\\M");
  text = text.replace(/\b((?:19|20)\d{2})\s*[-/]\s*((?:(?:19|20)\d{2})|\d{2})(?!\d)/g, (_, first: string, last: string) => {
    const yy = last.slice(-2);
    const century = last.length === 4 ? last.slice(0, 2) : first.slice(0, 2);
    const label = first + "-" + yy;
    years.push(label);
    add("year", label, "\\m" + first + " *[-/] *(" + yy + "|" + century + yy + ")\\M");
    return " ";
  });
  text = text.replace(/(£|\$|€|\bgbp|\busd|\beur)\s*['’]?\s*(bn|m|000s?)(?![\p{L}\p{N}]|[.,]\d)/gu,
    (label, symbol: keyof typeof money, suffix: string) => {
      const currency = money[symbol];
      const definition = scaleAliases[suffix === "000s" ? "000" : suffix]!;
      units.push({ currency, scale: definition.scale, label,
        pattern: currencyTokens[currency] + " *['’]? *" + definition.tokens + "\\M" });
      return " ";
    });
  text = text.replace(/\bnotes?\s+(\d{1,4})\b/g, (label, number: string) => {
    add("note", label, "\\mnotes?\\M +#?" + number + "\\M");
    return " ";
  });
  text = text.replace(/(?<![\p{L}\p{N}.,])(\(\s*|-\s*)?(£|\$|€|\bgbp|\busd|\beur)?\s*(-\s*)?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(%)?(\s*\))?(?![\p{L}\p{N}]|[.,]\d)/gu,
    (raw, before: string | undefined, symbol: keyof typeof money | undefined, sign: string | undefined,
      integer: string, decimal: string | undefined, percent: string | undefined, closing: string | undefined) => {
      if (before?.includes("(") && !closing) return raw;
      const amount = numberPattern(integer + (decimal ?? ""));
      const prefix = symbol ? currencyTokens[money[symbol]] + " *" : "";
      const negative = !!before || !!sign;
      const start = symbol && negative
        ? "(- *" + prefix + "|" + prefix + "- *)" : symbol ? prefix : negative ? "- *" : "";
      add("amount", raw.trim(), "(?<![[:alnum:]_.%$£€-])" + start + amount + (percent ? " *%" : "(?! *%)") +
        "(?![[:alnum:]_]|[.,][0-9])");
      return " ";
    });
  for (const scope of scopes) {
    add("scope", scope, "\\m" + scope.replaceAll(" ", " +") + "\\M");
    text = text.replaceAll(scope, " ");
  }
  // Quotes are a phrase request. Unmatched quote marks are treated as punctuation.
  const phrases: string[] = [];
  const quoted = normalize(query).matchAll(/"([^"]+)"/g);
  for (const phrase of quoted) {
    const words = wordTerms(phrase[1]!);
    if (!words.length) continue;
    const label = words.join(" ");
    phrases.push(label);
    add("phrase", label, "\\m" + words.join("[^[:alnum:]]+") + "\\M");
  }
  for (const token of new Set(wordTerms(text).filter(word => !stop.has(word)))) {
    const alias = Object.hasOwn(financialKeywordAliases, token) ? financialKeywordAliases[token] : undefined;
    terms.push({ label: token, expression: alias ? token + ' OR "' + alias + '"' : token });
  }
  if (terms.length > 32 || required.length + units.length > 12) throw new Error("Keyword query has too many clauses");
  return { terms, required, scopes, years, units, phrases,
    minimumTerms: terms.length <= 3 ? terms.length : Math.ceil(terms.length * 0.65) };
}

export type KeywordQuery = ReturnType<typeof parseKeywordQuery>;
