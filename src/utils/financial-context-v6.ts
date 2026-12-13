export function isNoteReference(header: string): boolean {
  return /^notes?(?:\s+(?:to\s+the\s+accounts|no\.?|number|reference))?$/i
    .test(header.trim());
}

export function isDescriptiveHeader(header: string): boolean {
  return /^(?:type of risk|relates to|description|particulars|item|category)$/i
    .test(header.trim());
}

export function isDescriptivePercentage(header: string): boolean {
  return /^(?:lower quartile|upper quartile|median)\s*\(\s*\d+(?:\.\d+)?%\s*\)$/i
    .test(header.trim());
}

export function extractTableUnit(text: string) {
  const match = text.trim().match(
    /^(?:in\s+)?(£|GBP)\s*['’]?\s*(000s?|k|m|bn|thousands?|millions?|billions?)([⁰¹²³⁴⁵⁶⁷⁸⁹]+\d*)?$/i
  );

  if (!match) return null;

  const unit = match[2].toLowerCase();

  const scale =
    /^(000s?|k|thousands?)$/.test(unit)
      ? "1000"
      : /^(m|millions?)$/.test(unit)
        ? "1000000"
        : "1000000000";

  const superscripts: Record<string, string> = {
    "⁰": "0",
    "¹": "1",
    "²": "2",
    "³": "3",
    "⁴": "4",
    "⁵": "5",
    "⁶": "6",
    "⁷": "7",
    "⁸": "8",
    "⁹": "9",
  };

  const footnote = match[3]
    ? Array.from(match[3])
        .map(char => superscripts[char] ?? char)
        .join("")
    : null;

  return {
    currency: "GBP",
    scale,
    footnote,
  };
}

export function hasExplicitGBP(value: string): boolean {
  return /^£\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/
    .test(value.trim());
}