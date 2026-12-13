import type { AnswerDocument, AnswerSources } from "../repositories/answer.repository";
import { generatedAnswerSchema, type GeneratedAnswer, type VerifiedClaim } from "../types/answer.types";
import { canonical } from "../utils/financial-v6-evidence";
import { sourceTextRange } from "../utils/numeric-evidence";
import { parseFinancialValue } from "../utils/financial-parser";
import type { GeneratedClaim } from "../types/answer.types";
import { originalNumericToken, type AnswerAtom } from "./answer-context.service";

export function parseGeneratedAnswer(raw: string) {
  if (Buffer.byteLength(raw, "utf8") > 48_000) throw new Error("Model answer exceeded output limit");
  return generatedAnswerSchema.parse(JSON.parse(raw));
}

function decimal(value: string) {
  return /^[\d,.\s()+\-−]+$/.test(value) && value.replace(/\D/g, "").length <= 58
    ? parseFinancialValue(value).numericValue : null;
}

function equivalentMonetaryClaim(claim: GeneratedClaim, expected: GeneratedClaim) {
  if (claim.claimType !== "NUMERIC" || expected.claimType !== "NUMERIC" || !expected.currency || !expected.scale ||
      !claim.rawValue || !expected.rawValue || !claim.numericValue || !expected.numericValue) return false;
  const { text, rawValue, numericValue, ...fields } = claim;
  const { text: sourceText, rawValue: sourceValue, numericValue: sourceNumber, ...sourceFields } = expected;
  const normalizedNumber = decimal(sourceNumber);
  if (!normalizedNumber || canonical(fields) !== canonical(sourceFields) || decimal(numericValue) !== normalizedNumber) return false;
  const original = parseFinancialValue(sourceValue);
  function equivalentToken(token: string) {
    if (token.replace(/\D/g, "").length > 58) return false;
    const parsed = parseFinancialValue(token);
    return parsed.kind === "NUMERIC" && !parsed.isPercentage && parsed.numericValue === normalizedNumber &&
      (parsed.currency ? parsed.currency === expected.currency && parsed.scale === expected.scale :
        !original.currency && /^[\d,.\s()+\-−]+$/.test(token));
  }
  if (!equivalentToken(rawValue)) return false;
  const start = sourceText.lastIndexOf(" — ") + 3;
  const prefix = sourceText.slice(0, start) + (expected.approximate ? "approximate " : "");
  if (!sourceText.startsWith(prefix + sourceValue) || !text.startsWith(prefix)) return false;
  const suffix = sourceText.slice(prefix.length + sourceValue.length);
  return text.endsWith(suffix) && equivalentToken(text.slice(prefix.length, text.length - suffix.length));
}

export function verifyClaims(generated: GeneratedAnswer, allowed: AnswerAtom[], scope: AnswerDocument, sources: AnswerSources) {
  const atoms = new Map(allowed.map(atom => [atom.citation.citationId, atom]));
  const accepted: VerifiedClaim[] = [];
  const citations = [];
  const rejected: { claimIndex: number; reason: string }[] = [];
  const seen = new Set<string>();
  for (const [claimIndex, claim] of generated.claims.entries()) {
    const [id] = claim.evidenceIds;
    const atom = atoms.get(id);
    let reason: string | null = null;
    if (claim.claimType === "CALCULATION") reason = "CALCULATION_REQUIRES_INDEPENDENTLY_VERIFIED_OPERANDS";
    else if (claim.evidenceIds.length !== 1 || !atom) reason = "UNKNOWN_OR_COMBINED_EVIDENCE_ID";
    else if (atom.citation.documentId !== scope.documentId || atom.citation.attachmentId !== scope.attachmentId) reason = "CITATION_OUTSIDE_DOCUMENT";
    else if (seen.has(atom.requirementId)) reason = "DUPLICATE_REQUIREMENT";
    else if (canonical(claim) !== canonical(atom.claim) && !equivalentMonetaryClaim(claim, atom.claim)) {
      reason = "CLAIM_DIFFERS_FROM_VERIFIABLE_SOURCE_ASSERTION";
    }
    else if (claim.claimType === "NUMERIC" && !originalNumericToken(atom, scope, sources)) reason = "SOURCE_TOKEN_OFFSET_MISMATCH";
    else if (claim.claimType === "EMAIL" && !sources.segments.some(segment => segment.id === atom.citation.emailSegmentId &&
      segment.emailId === scope.emailId && !!sourceTextRange(segment.rawText, claim.text))) reason = "EMAIL_EXCERPT_NOT_IN_SCOPED_SEGMENT";
    else if (claim.claimType === "NARRATIVE" && !sources.units.some(source => atom.citation.sourceUnitIds.includes(source.id) &&
      source.batch.documentId === scope.documentId && !!sourceTextRange(source.rawText ?? "", claim.text))) reason = "NARRATIVE_EXCERPT_NOT_IN_SOURCE";
    if (reason || !atom) {
      rejected.push({ claimIndex, reason: reason ?? "UNKNOWN_EVIDENCE" });
      continue;
    }
    seen.add(atom.requirementId);
    citations.push(atom.citation);
    accepted.push({ ...atom.claim, requirementId: atom.requirementId,
      needsReview: atom.needsReview, independentlyVerifiedCalculationInput: false });
  }
  return { accepted, citations, rejected };
}
