import { FinancialDecimal } from "../utils/financial-v6-evidence";

interface VerifiedOperand {
  value: string;
  currency: string;
  scale: string;
  scope: string;
  period: string;
  verifiedCalculationInput: boolean;
  needsReview: boolean;
}

/** Future entry point for authorized operands. Retrieved candidates never qualify automatically. */
export function calculateVerifiedFinancial(
  operation: "difference" | "percentageChange" | "total" | "reconcile",
  operands: VerifiedOperand[],
  expected: { scope: string; periods: string[] },
) {
  const first = operands[0];
  const comparison = operation === "difference" || operation === "percentageChange";
  if (!first || !expected.scope || !["difference", "percentageChange", "total", "reconcile"].includes(operation) ||
      expected.periods.length !== operands.length || (comparison || operation === "reconcile") && operands.length !== 2 ||
      comparison && expected.periods[0] === expected.periods[1] ||
      !comparison && new Set(expected.periods).size !== 1 ||
      !/^[A-Z]{3}$/.test(first.currency) || !/^[1-9]\d{0,14}$/.test(first.scale) ||
      operands.some((item, index) => item.verifiedCalculationInput !== true || item.needsReview ||
        item.scope !== expected.scope || !item.period || item.period !== expected.periods[index] ||
        item.currency !== first.currency || item.scale !== first.scale || !/^-?\d{1,60}(?:\.\d{1,30})?$/.test(item.value))) {
    throw new Error("Calculation requires independently verified operands with compatible units, scope and periods");
  }
  const values = operands.map(item => new FinancialDecimal(item.value));
  const [current, baseline] = values;
  if (operation === "percentageChange") {
    if (baseline.isZero()) throw new Error("Percentage change has a zero baseline");
    return { value: current.minus(baseline).div(baseline).times(100).toFixed(), measurement: "percentage" as const };
  }
  const value = operation === "total" ? values.reduce((sum, item) => sum.plus(item), new FinancialDecimal(0)) :
    operation === "difference" ? current.minus(baseline).abs() : current.minus(baseline);
  return { value: value.toFixed(), measurement: "amount" as const, currency: first.currency, scale: first.scale };
}
