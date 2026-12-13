import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { evidenceRerankingConfig } from "../config/evidence-reranking";
import { EvidenceRerankingService } from "../services/evidence-reranking.service";
import { resolveKeywordScope } from "../services/keyword-search.service";
import { analyzeFinancialQuery } from "../utils/financial-query-analysis";
import { evidenceDiagnostic, saveEvidenceDiagnostic } from "../utils/reranking-diagnostics";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    "candidate-k": { type: "string" }, "top-k": { type: "string" }, "max-additional": { type: "string" }, output: { type: "string" },
  } });
  const [emailId, ...words] = positionals;
  if (!emailId || !words.length || values.output !== undefined && !values.output.trim()) throw new Error("Supply an email UUID and query");
  const query = words.join(" ");
  const options = {
    candidateK: Number(values["candidate-k"] ?? 20), topK: Number(values["top-k"] ?? 8),
    maxAdditionalSearches: Number(values["max-additional"] ?? 4),
  };
  evidenceRerankingConfig(options);
  analyzeFinancialQuery(query);
  const result = await new EvidenceRerankingService().search(await resolveKeywordScope(emailId), query, options);
  console.log(JSON.stringify({
    query, topics: result.intent.topics, arithmetic: result.intent.arithmetic, coverage: result.coverage,
    status: result.status, coverageStatus: result.coverageStatus, missingEvidence: result.missingEvidence,
    visualEvidence: result.visualEvidence,
    originalRanking: result.original.results.map(({ chunkId, pageNumbers, rrfScore }) => ({ chunkId, pageNumbers, rrfScore })),
    decomposition: result.decomposition, verificationMs: Math.round(result.verificationMs),
    retrievalMs: Math.round(result.retrievalDurationMs), rerankingMs: Math.round(result.rerankingDurationMs),
  }));
  const selected = new Map(result.selected.map(candidate => [candidate.hit.chunkId, candidate.selectionPosition]));
  for (const candidate of result.reranked.filter(candidate => candidate.rerankedPosition <= options.topK || selected.has(candidate.hit.chunkId))) {
    console.log(JSON.stringify({ ...evidenceDiagnostic(candidate), selected: selected.get(candidate.hit.chunkId) ?? null }));
  }
  if (values.output) await saveEvidenceDiagnostic(values.output, result);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
