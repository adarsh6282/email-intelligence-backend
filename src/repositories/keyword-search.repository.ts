import { performance } from "node:perf_hooks";
import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { chunkingConfig } from "../config/chunking";
import type { KeywordQuery, TextSearchConfig } from "../utils/keyword-query";
import type { ChunkType } from "../types/chunking.types";
import type { EmbeddingScope } from "./embedding.repository";
import { presentSearchRow } from "./vector-search.repository";

export interface KeywordScope extends EmbeddingScope {
  sourceSha256: string;
  financialRevision: string;
  financialRevisionHash: string;
  financialManifestHash: string;
}

interface KeywordRow {
  chunkId: string; documentId: string; revision: string; chunkKey: string; contentSha256: string;
  type: ChunkType; content: string; evidenceJson: string;
  pageNumbers: number[]; sourceUnitIds: string[]; threadSegmentId: string | null; visualExtractionId: string | null;
  needsReview: boolean; score: number; matchedTerms: string[]; matchedFinancialSourceIds: string[]; matchedCount: number;
}

const groupedThousands = "(?<=[0-9]),(?=[0-9]{3}(?![0-9]))";
const negativeParentheses = "\\( *([£$€]? *[0-9]+(\\.[0-9]+)? *%?) *\\)";
function canonicalText(expression: Prisma.Sql) {
  return Prisma.sql`regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    translate(lower(${expression}), '‐‑‒–—−  ', '------  '),
    '[[:space:]]+', ' ', 'g'), ${groupedThousands}, '', 'g'), ${negativeParentheses}, '-\\1', 'g'),
    '(^|[^[:alnum:]_])(-) +(?=[£$€]?[0-9])', '\\1\\2', 'g')`;
}

export function keywordSearchSql(scope: KeywordScope, parsed: KeywordQuery, config: TextSearchConfig, limit: number) {
  if (!["english", "simple"].includes(config) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("Invalid lexical configuration or result limit");
  }
  const structural = parsed.required.filter(clause => ["scope", "year", "amount", "row"].includes(clause.kind));
  const termText = parsed.terms.map(term => term.label).join(" ");
  return Prisma.sql`
    WITH configuration AS (
      SELECT ${config}::regconfig AS cfg,
        ${JSON.stringify(parsed.required)}::jsonb AS required,
        ${JSON.stringify(parsed.units)}::jsonb AS units,
        ${JSON.stringify(structural)}::jsonb AS structural
    ), terms AS MATERIALIZED (
      SELECT t.label, websearch_to_tsquery(configuration.cfg, t.expression) AS query
      FROM configuration, jsonb_to_recordset(${JSON.stringify(parsed.terms)}::jsonb) AS t(label text, expression text)
    ), scoped AS MATERIALIZED (
      SELECT c.id AS "chunkId", c."documentId", c.revision, c."chunkKey", c."contentSha256", c.type::text AS type, c.content, c."evidenceJson",
        c."pageNumbers", c."sourceUnitIds", c."threadSegmentId", c."visualExtractionId", c."needsReview",
        c."evidenceJson"::jsonb AS evidence
      FROM "Chunk" c JOIN "Document" d ON d.id = c."documentId" JOIN "Attachment" a ON a.id = d."attachmentId"
      WHERE a."emailId" = ${scope.emailId}::uuid AND d.id = ${scope.documentId}::uuid
        AND c.revision = ${scope.revision ?? chunkingConfig.revision} AND d."sourceSha256" = ${scope.sourceSha256}
        AND c."contentSha256" = encode(sha256(convert_to(c.content, 'UTF8')), 'hex')
        AND c."evidenceJson"::jsonb ->> 'documentSha256' = ${scope.sourceSha256}
        AND c."evidenceJson"::jsonb ->> 'financialRevision' = ${scope.financialRevision}
        AND c."evidenceJson"::jsonb ->> 'financialRevisionHash' = ${scope.financialRevisionHash}
        AND c."evidenceJson"::jsonb ->> 'financialManifestHash' = ${scope.financialManifestHash}
    ), fields AS MATERIALIZED (
      SELECT s.*, cfg.cfg, cfg.required, cfg.units, cfg.structural,
        concat_ws(' ', s.evidence ->> 'subject', substring(s.content from '(?n)^Section: ([^\\n]+)'),
          s.evidence ->> 'captions') AS headings,
        CASE WHEN s.type = 'TABLE' THEN regexp_replace(s.content, '(?n)^Row: .* \\| Original value: .*$', '', 'g')
          ELSE s.content END AS source_text,
        coalesce(fin.labels, '') AS financial_text, coalesce(fin.matching, ARRAY[]::text[]) AS financial_matches,
        coalesce(fin.cells, 0) AS financial_count
      FROM scoped s CROSS JOIN configuration cfg
      LEFT JOIN LATERAL (
        SELECT string_agg(concat_ws(' ', cell.headers, cell.values), ' ') AS labels, count(*) AS cells,
          array_agg(cell.id ORDER BY cell.id) FILTER (WHERE
            jsonb_array_length(cfg.structural) + jsonb_array_length(cfg.units) > 0 AND NOT EXISTS (
            SELECT 1 FROM jsonb_to_recordset(cfg.structural) AS criterion(pattern text, kind text)
            WHERE NOT ((CASE WHEN criterion.kind = 'amount' THEN ${canonicalText(Prisma.sql`cell.values`)}
              WHEN criterion.kind = 'row' THEN ${canonicalText(Prisma.sql`cell.row_headers`)}
              ELSE ${canonicalText(Prisma.sql`cell.headers`)} END) ~ criterion.pattern)
          ) AND NOT EXISTS (
            SELECT 1 FROM jsonb_to_recordset(cfg.units) AS unit(currency text, scale text)
            WHERE (cell.currency, cell.scale) IS DISTINCT FROM (unit.currency, unit.scale)
          )) AS matching
        FROM (
          SELECT f ->> 'sourceUnitId' AS id, f ->> 'currency' AS currency, f ->> 'scale' AS scale,
            translate(f ->> 'rowHeaders', '[]",', '    ') AS row_headers,
            concat_ws(' ', translate(f ->> 'rowHeaders', '[]",', '    '), translate(f ->> 'columnHeaders', '[]",', '    '),
              (SELECT string_agg(ref ->> 'text', ' ') FROM jsonb_array_elements(coalesce(f -> 'context', '[]'::jsonb)) ref)) AS headers,
            concat_ws(' ', f ->> 'rawValue',
              CASE WHEN (f ->> 'rawValue') ~ '^[ -]*[0-9]' THEN concat(f ->> 'currency', ' ', f ->> 'rawValue') END) AS values
          FROM jsonb_array_elements(coalesce(s.evidence -> 'financialCells', '[]'::jsonb)) f
        ) cell
      ) fin ON true
    ), searchable AS MATERIALIZED (
      SELECT f.*,
        CASE WHEN jsonb_array_length(f.required) + jsonb_array_length(f.units) > 0
          THEN ${canonicalText(Prisma.sql`concat_ws(' ', f.source_text, f.headings, f.financial_text)`)} ELSE '' END AS literals,
        setweight(to_tsvector(f.cfg, f.headings), 'A') ||
        setweight(to_tsvector(f.cfg, f.financial_text), 'B') ||
        setweight(to_tsvector(f.cfg, f.source_text), 'C') AS tokens
      FROM fields f
    ), ranked AS (
      SELECT s.*, hits.labels, hits.relevance
      FROM searchable s
      CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(t.label ORDER BY t.label), ARRAY[]::text[]) AS labels,
          coalesce(sum(ts_rank_cd(s.tokens, t.query)), 0) AS relevance
        FROM terms t WHERE numnode(t.query) > 0 AND s.tokens @@ t.query
      ) hits
      WHERE cardinality(hits.labels) >= ${parsed.minimumTerms}::int
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(s.required) AS criterion(pattern text, kind text)
          WHERE NOT (s.literals ~ criterion.pattern)
            AND NOT (criterion.kind IN ('amount', 'scope', 'year', 'row') AND cardinality(s.financial_matches) > 0))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(s.units) AS unit(pattern text)
          WHERE NOT (s.literals ~ unit.pattern) AND cardinality(s.financial_matches) = 0)
        AND (s.financial_count = 0 OR jsonb_array_length(s.structural) + jsonb_array_length(s.units) = 0
          OR cardinality(s.financial_matches) > 0)
    )
    SELECT "chunkId", "documentId", revision, "chunkKey", "contentSha256", type, content, "evidenceJson", "pageNumbers",
      "sourceUnitIds", "threadSegmentId", "visualExtractionId", "needsReview",
      (cardinality(labels) + relevance + 0.5 * ts_rank_cd(tokens, plainto_tsquery(cfg, ${termText}))
        + 2 * ts_rank_cd(tokens, phraseto_tsquery(cfg, ${termText})))::float8 AS score,
      labels || ${[...parsed.required.map(clause => clause.label), ...parsed.units.map(unit => unit.label)]}::text[] AS "matchedTerms",
      CASE WHEN jsonb_array_length(structural) + jsonb_array_length(units) > 0 THEN financial_matches ELSE ARRAY[]::text[] END AS "matchedFinancialSourceIds",
      count(*) OVER()::int AS "matchedCount"
    FROM ranked ORDER BY score DESC, "chunkKey" ASC, "chunkId" ASC LIMIT ${limit}::int
  `;
}

type Plan = { "Node Type": string; "Index Name"?: string; Plans?: Plan[] };
interface Explain { Plan: Plan; "Execution Time": number; "Planning Time": number }
export function planIndexes(plan: Plan): string[] {
  return [...(plan["Index Name"] ? [plan["Index Name"]] : []), ...(plan.Plans ?? []).flatMap(planIndexes)];
}

export class KeywordSearchRepository {
  async search(scope: KeywordScope, parsed: KeywordQuery, config: TextSearchConfig, limit: number, explain: boolean) {
    if (!(parsed.terms.length || parsed.required.length || parsed.units.length)) {
      return { results: [], matchedCount: 0, databaseWallMs: 0, plan: null, indexesUsed: [] as string[] };
    }
    const sql = keywordSearchSql(scope, parsed, config, limit);
    const started = performance.now();
    const rows = await prisma.$queryRaw<KeywordRow[]>(sql);
    const databaseWallMs = performance.now() - started;
    const plan = explain ? (await prisma.$queryRaw<{ "QUERY PLAN": Explain[] }[]>(
      Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`))[0]?.["QUERY PLAN"]?.[0] ?? null : null;
    return { results: rows.map(({ matchedCount: _, ...row }) => presentSearchRow(row)), matchedCount: rows[0]?.matchedCount ?? 0,
      databaseWallMs, plan, indexesUsed: plan ? [...new Set(planIndexes(plan.Plan))] : [] };
  }
}
