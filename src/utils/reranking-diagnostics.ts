import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvidenceRerankingService } from "../services/evidence-reranking.service";

type Result = Awaited<ReturnType<EvidenceRerankingService["search"]>>;

export function evidenceDiagnostic(result: Result["reranked"][number]) {
  return {
    chunkId: result.hit.chunkId, pages: result.hit.pageNumbers, type: result.hit.type,
    originalRank: result.originalHybridRank, rerankedPosition: result.rerankedPosition,
    rrf: result.originalHybridRank === null ? null : result.hit.rrfScore, score: result.score, contributions: result.contributions,
    classification: result.classification, potentialAnswerBearing: result.potentialAnswerBearing, questionOnly: result.questionOnly,
    needsReview: result.hit.needsReview, reviewReasons: result.reviewReasons,
    verifiedCalculationInput: result.verifiedCalculationInput,
    constraints: result.matches.map(match => ({
      id: match.requirementId, period: match.period, scope: match.scope, restatement: match.restatement,
      observedPeriods: match.observedPeriods, observedScopes: match.observedScopes,
      potential: match.potential, approximate: match.approximate,
      numericToken: match.value?.original ?? null, measurementType: match.value?.measurement ?? null,
      currency: match.value?.currency ?? null, scale: match.value?.scale ?? null,
      sourceAssociation: match.association, sourceIds: match.sourceIds, rejectedBecause: match.rejectionReasons,
    })),
  };
}

export async function saveEvidenceDiagnostic(output: string, data: unknown) {
  const filename = path.resolve(output);
  await writeFile(filename, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log("Saved local report", filename);
}
