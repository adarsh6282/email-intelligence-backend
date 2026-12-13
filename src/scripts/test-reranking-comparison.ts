import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { evidenceFollowUpQueries, keywordFollowUpQueries, step27Queries } from "../config/retrieval-diagnostics";
import { evidenceRerankingConfig } from "../config/evidence-reranking";
import { EvidenceRerankingService } from "../services/evidence-reranking.service";
import { resolveKeywordScope } from "../services/keyword-search.service";
import { compareRankedResults } from "../utils/retrieval-comparison";
import { saveEvidenceDiagnostic } from "../utils/reranking-diagnostics";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    limit: { type: "string" }, "top-k": { type: "string" }, output: { type: "string" }, "max-additional": { type: "string" },
  } });
  const queries = [...step27Queries, ...keywordFollowUpQueries, ...evidenceFollowUpQueries];
  const [emailId] = positionals;
  const limit = Number(values.limit ?? queries.length);
  const topK = Number(values["top-k"] ?? 8);
  const maxAdditionalSearches = Number(values["max-additional"] ?? 4);
  if (!emailId || positionals.length !== 1 || !Number.isInteger(limit) || limit < 1 || limit > queries.length ||
      values.output !== undefined && !values.output.trim()) throw new Error("Supply one email UUID and a query limit from 1 to " + queries.length);
  const options = { topK, candidateK: Math.max(20, topK), maxAdditionalSearches };
  evidenceRerankingConfig(options);
  const scope = await resolveKeywordScope(emailId);
  const prepared = await new EvidenceRerankingService().prepare(scope, options);
  const runs = [];
  for (const query of queries.slice(0, limit)) {
    const result = await prepared.search(query);
    const selected = result.selected.map(candidate => candidate.hit);
    const comparisons = {
      selectedVsVector: compareRankedResults(selected, result.original.vector, topK),
      selectedVsKeyword: compareRankedResults(selected, result.original.keyword, topK),
      selectedVsRrf: compareRankedResults(selected, result.original.results, topK),
    };
    const retrievedOnly = new Set(result.original.results.map(hit => hit.chunkId));
    const selectedFromDecomposition = selected.filter(hit => !retrievedOnly.has(hit.chunkId)).map(hit => hit.chunkId);
    runs.push({ result, comparisons, selectedFromDecomposition });
    console.log(JSON.stringify({
      query, status: result.status, coverageStatus: result.coverageStatus, counts: result.original.diagnostics, coverage: result.coverage,
      missingEvidence: result.missingEvidence, selectedPages: comparisons.selectedVsRrf.firstPages, selectedFromDecomposition,
      rrfOverlap: comparisons.selectedVsRrf.overlap, retrievalMs: Math.round(result.retrievalDurationMs),
      rerankingMs: Math.round(result.rerankingDurationMs),
    }));
  }
  if (values.output) await saveEvidenceDiagnostic(values.output, {
    scope, limit, options, verificationMs: prepared.verificationMs,
    interpretation: "The baselines use the original retrieval run. Coverage and overlap describe evidence selection using deterministic rules. Independent relevance labels are unavailable.",
    runs,
  });
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
