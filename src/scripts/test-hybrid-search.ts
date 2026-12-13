import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import type { HybridRetrievalConfig } from "../config/hybrid-retrieval";
import { HybridSearchService } from "../services/hybrid-search.service";
import { resolveKeywordScope } from "../services/keyword-search.service";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    "top-k": { type: "string" }, "vector-k": { type: "string" }, "keyword-k": { type: "string" },
    "rrf-k": { type: "string" }, "keyword-config": { type: "string" },
  } });
  const [emailId, ...words] = positionals;
  if (!emailId || !words.length) throw new Error("Supply an email UUID and search question");
  const config: Partial<HybridRetrievalConfig> = {};
  const numericFlags = { "top-k": "finalTopK", "vector-k": "vectorTopK", "keyword-k": "keywordTopK", "rrf-k": "rrfConstant" } as const;
  for (const flag of Object.keys(numericFlags) as (keyof typeof numericFlags)[]) {
    if (values[flag] !== undefined) config[numericFlags[flag]] = Number(values[flag]);
  }
  const mode = values["keyword-config"];
  if (mode !== undefined) {
    if (mode !== "english" && mode !== "simple") throw new Error("--keyword-config must be english or simple");
    config.keywordConfiguration = mode;
  }
  const result = await new HybridSearchService().search(await resolveKeywordScope(emailId), words.join(" "), config);
  console.log(JSON.stringify({
    query: result.query, status: result.status, chunkRevision: result.chunkRevision, financialRevision: result.financialRevision,
    config: result.config, ...result.diagnostics,
    verificationMs: Math.round(result.verificationMs), vectorMs: Math.round(result.vectorMs),
    keywordMs: Math.round(result.keywordMs), totalMs: Math.round(result.totalDurationMs),
  }));
  for (const [index, hit] of result.results.entries()) {
    console.log(JSON.stringify({
      rank: index + 1, id: hit.chunkId, type: hit.type, source: hit.retrievalSource, rrf: hit.rrfScore,
      vectorRank: hit.vectorRank, keywordRank: hit.keywordRank, pages: hit.pageNumbers,
      review: hit.needsReview, verifiedCalculationInput: hit.verifiedCalculationInput,
      ...(index < 3 && { snippet: hit.content.replace(/\s+/g, " ").slice(0, 180) }),
    }));
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
