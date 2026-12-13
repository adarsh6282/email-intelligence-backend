import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { prisma } from "../config/database";
import { keywordFollowUpQueries, step27Queries } from "../config/retrieval-diagnostics";
import { HybridSearchService } from "../services/hybrid-search.service";
import { resolveKeywordScope } from "../services/keyword-search.service";
import { compareRankedResults } from "../utils/retrieval-comparison";

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    limit: { type: "string" }, "top-k": { type: "string" }, output: { type: "string" },
  } });
  const [emailId, unexpected] = positionals;
  const queries = [...step27Queries, ...keywordFollowUpQueries];
  const limit = Number(values.limit ?? queries.length);
  const topK = Number(values["top-k"] ?? 20);
  if (!emailId || unexpected !== undefined || !Number.isSafeInteger(limit) || limit < 1 || limit > queries.length ||
      !Number.isSafeInteger(topK) || topK < 1 || topK > 50) throw new Error("Supply an email UUID, --limit (1–18), and --top-k (1–50)");
  if (values.output !== undefined && !values.output.trim()) throw new Error("Supply a local filename for --output");

  const scope = await resolveKeywordScope(emailId);
  const prepared = await new HybridSearchService().prepare(scope, {
    finalTopK: topK,
    // Fetch enough candidates so each baseline can also be sliced at the requested cutoff.
    ...(topK > 40 && { vectorTopK: topK, keywordTopK: topK }),
  });
  const runs = [];
  for (const query of queries.slice(0, limit)) {
    const run = await prepared.search(query);
    const { vector, keyword, results } = run;
    const comparisons = {
      hybridVsVector: compareRankedResults(results, vector, topK),
      hybridVsKeyword: compareRankedResults(results, keyword, topK),
      vectorVsKeyword: compareRankedResults(vector, keyword, topK),
    };
    const aboveBothBaselines = comparisons.hybridVsVector.firstOnlyIds.filter(id => comparisons.hybridVsKeyword.firstOnlyIds.includes(id));
    runs.push({ ...run, comparisons, aboveBothBaselines });
    console.log(JSON.stringify({
      query, ...run.diagnostics, vectorMs: Math.round(run.vectorMs), keywordMs: Math.round(run.keywordMs),
      hybridMs: Math.round(run.totalDurationMs), hybridPages: comparisons.hybridVsVector.firstPages,
      hybridVsVector: comparisons.hybridVsVector.overlap, hybridVsKeyword: comparisons.hybridVsKeyword.overlap,
    }));
  }
  if (values.output) {
    const filename = path.resolve(values.output);
    await writeFile(filename, JSON.stringify({
      scope, topK, verificationMs: prepared.verificationMs,
      notes: [
        "The baselines are slices of the original channel rankings from the same execution used for RRF.",
        "Overlap and page coverage describe retrieval agreement. No independently labeled relevance set was used.",
        "The suite includes the unsupported lunar-spending query when the selected limit reaches its position.",
        "Channel and per-query times exclude the one-time document verification. RRF score measures rank, not factual support.",
      ],
      runs,
    }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log("Saved local report", filename);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
