-- Step 29 proposal for review. This file is outside Prisma migrations.
-- Use this candidate filter only after approval and benchmarking in a test database.
-- Run CREATE INDEX CONCURRENTLY outside a transaction. Start with Simple to
-- measure index size, build cost, changes in plans, and end-to-end latency.
--
-- The current query computes tokens after materializing scoped chunks and
-- expands JSON arrays into multiple rows. A direct GIN index on content or
-- JSON would omit evidence indexed by the text expression below.

CREATE FUNCTION chunk_keyword_tokens_v1(
  cfg regconfig, chunk_type text, content text, evidence jsonb
) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
  SELECT
    setweight(to_tsvector(cfg, concat_ws(' ', evidence ->> 'subject',
      substring(content from '(?n)^Section: ([^\n]+)'), evidence ->> 'captions')), 'A')
    ||
    setweight(to_tsvector(cfg, coalesce((
      SELECT string_agg(concat_ws(' ',
        concat_ws(' ', translate(f ->> 'rowHeaders', '[]",', '    '),
          translate(f ->> 'columnHeaders', '[]",', '    '),
          (SELECT string_agg(ref ->> 'text', ' ' ORDER BY context_pos)
           FROM jsonb_array_elements(coalesce(f -> 'context', '[]'::jsonb))
             WITH ORDINALITY AS context_refs(ref, context_pos))),
        concat_ws(' ', f ->> 'rawValue',
          CASE WHEN (f ->> 'rawValue') ~ '^[ -]*[0-9]'
            THEN concat(f ->> 'currency', ' ', f ->> 'rawValue') END)
      ), ' ' ORDER BY cell_pos)
      FROM jsonb_array_elements(coalesce(evidence -> 'financialCells', '[]'::jsonb))
        WITH ORDINALITY AS cells(f, cell_pos)
    ), '')), 'B')
    ||
    setweight(to_tsvector(cfg,
      CASE WHEN chunk_type = 'TABLE'
        THEN regexp_replace(content, '(?n)^Row: .* \| Original value: .*$', '', 'g')
        ELSE content END), 'C');
$function$;

-- PostgreSQL enum-to-text casts are STABLE because labels can be renamed.
-- This expression uses an enum comparison and passes a literal classification.
CREATE INDEX CONCURRENTLY "Chunk_keyword_simple_v1_idx" ON "Chunk"
USING GIN (chunk_keyword_tokens_v1(
  'pg_catalog.simple'::regconfig, CASE WHEN type = 'TABLE' THEN 'TABLE' ELSE '' END,
  content, "evidenceJson"::jsonb
));

-- Add English only if its measured workload justifies the extra index:
-- CREATE INDEX CONCURRENTLY "Chunk_keyword_english_v1_idx" ON "Chunk"
-- USING GIN (chunk_keyword_tokens_v1(
--   'pg_catalog.english'::regconfig, CASE WHEN type = 'TABLE' THEN 'TABLE' ELSE '' END,
--   content, "evidenceJson"::jsonb
-- ));
--
-- Proposed repository change: with minimumTerms > 0, add
--   chunk_keyword_tokens_v1('pg_catalog.simple'::regconfig,
--     CASE WHEN c.type = 'TABLE' THEN 'TABLE' ELSE '' END,
--     c.content, c."evidenceJson"::jsonb) @@ $prefilter::tsquery
-- in the base Chunk scan. Bind the OR of nonempty channel term queries as the
-- prefilter. Keep literal-only queries on the current path. Select the fixed
-- Simple or English SQL expression from an allowlist so the expression can
-- match the appropriate index under prepared plans. Retain the existing
-- scope, hash, literal and in-cell filters, then rank the filtered candidates.
--
-- Before enabling: compare weighted tokens, candidate sets and rank ordering
-- against the current query, then run EXPLAIN (ANALYZE, BUFFERS) for selective
-- and broad queries. Rebuild affected indexes after a text-search dictionary
-- change. Revise the function and index together when the projection changes.
