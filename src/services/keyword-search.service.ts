import { prisma } from "../config/database";
import { ChunkRepository } from "../repositories/chunk.repository";
import { KeywordSearchRepository, type KeywordScope } from "../repositories/keyword-search.repository";
import type { EmbeddingScope } from "../repositories/embedding.repository";
import { chunkKey } from "../utils/chunk-integrity";
import { parseKeywordQuery, type TextSearchConfig } from "../utils/keyword-query";
import type { NumericSourceUnit } from "../utils/numeric-evidence";
import { verifyChunkCoverage, verifyChunkManifest } from "./chunk-verification.service";
import { ValidationService } from "./validation.service";
import { supplementalCheckpoint } from "../config/chunking";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function resolveKeywordScope(emailId: string) {
  if (!uuid.test(emailId)) throw new Error("Invalid email UUID");
  const documents = await prisma.document.findMany({ where: { attachment: { emailId } }, select: { id: true } });
  if (documents.length !== 1) throw new Error("Expected one document for the supplied email");
  return { emailId, documentId: documents[0]!.id };
}

type EvidenceHit = Pick<Awaited<ReturnType<KeywordSearchRepository["search"]>>["results"][number],
  "chunkKey" | "content" | "contentSha256" | "type" | "pageNumbers" | "sourceUnitIds" | "threadSegmentId" |
  "visualExtractionId" | "needsReview" | "evidence">;

export function assertKeywordEvidence(result: EvidenceHit, verified: ReturnType<typeof verifiedEvidenceMap>) {
  const expected = verified.get(result.chunkKey);
  if (!expected || expected.content !== result.content || expected.contentSha256 !== result.contentSha256 ||
      expected.type !== result.type || expected.threadSegmentId !== result.threadSegmentId ||
      expected.visualExtractionId !== result.visualExtractionId || expected.needsReview !== result.needsReview ||
      JSON.stringify(expected.pageNumbers) !== JSON.stringify(result.pageNumbers) ||
      JSON.stringify(expected.sourceUnitIds) !== JSON.stringify(result.sourceUnitIds) ||
      expected.evidenceJson !== JSON.stringify(result.evidence)) throw new Error("Keyword result differs from verified chunk evidence");
}

function verifiedEvidenceMap(chunks: Awaited<ReturnType<ChunkRepository["readCommitted"]>>) {
  return new Map(chunks.map(({ chunkKey: key, ...chunk }) => {
    if (chunkKey(chunk) !== key) throw new Error("Unverified keyword chunk identity");
    return [key, chunk] as const;
  }));
}

export class KeywordSearchService {
  constructor(private readonly repository = new KeywordSearchRepository()) {}

  async prepare(scope: EmbeddingScope) {
    if (!uuid.test(scope.emailId) || !uuid.test(scope.documentId)) throw new Error("Invalid keyword search scope");
    const authorized = await prisma.document.findFirst({
      where: { id: scope.documentId, attachment: { emailId: scope.emailId } },
      select: { id: true, attachment: { select: { email: { select: { job: { select: { error: true } } } } } } },
    });
    if (!authorized) return null;
    if (authorized.attachment?.email.job?.error === supplementalCheckpoint) throw new Error("Supplemental evidence is being prepared");
    const report = await new ValidationService().validateDocument(scope.emailId);
    if (report.documentId !== scope.documentId || !report.retrievalEligible || !report.financialRevision ||
        !report.financialRevisionHash || !report.financialManifestHash) throw new Error("Document validation blocks keyword retrieval");
    const committed = await new ChunkRepository().readCommittedRows(scope.documentId, report.chunkRevision);
    const ids = new Map(committed.map(chunk => [chunk.chunkKey, chunk.id]));
    const chunks = committed.map(({ id: _id, createdAt: _createdAt, ...chunk }) => chunk);
    const sources = new Map<string, NumericSourceUnit>();
    const manifest = await verifyChunkCoverage(scope.emailId, report, chunks, units => {
      for (const { id, batchId, parentSourceKey, type, label, rawText, pageNumbers, provenanceJson } of units) {
        sources.set(id, { id, batchId, parentSourceKey, type, label, rawText, pageNumbers, provenanceJson });
      }
    });
    await verifyChunkManifest(scope.emailId, manifest);
    const verified = verifiedEvidenceMap(chunks);
    const checked: KeywordScope = { ...scope, revision: manifest.revision, sourceSha256: report.sourceSha256, financialRevision: report.financialRevision,
      financialRevisionHash: report.financialRevisionHash, financialManifestHash: report.financialManifestHash };
    const assertEvidence = (hit: EvidenceHit & { chunkId: string; documentId: string; revision: string }) => {
      if (hit.documentId !== scope.documentId || hit.revision !== manifest.revision || ids.get(hit.chunkKey) !== hit.chunkId) {
        throw new Error("Retrieval result has an unverified document, revision or chunk ID");
      }
      assertKeywordEvidence(hit, verified);
    };
    return {
      manifest, assertEvidence, sourceUnit: (id: string) => sources.get(id),
      search: async (query: string, options: { config?: TextSearchConfig; limit?: number; explain?: boolean } = {}) => {
        const parsed = parseKeywordQuery(query);
        const config = options.config ?? "english";
        const result = await this.repository.search(checked, parsed, config, options.limit ?? 5, options.explain ?? false);
        for (const hit of result.results) assertEvidence(hit);
        return { originalQuery: query, parsed, config, returnedCount: result.results.length, ...result };
      },
    };
  }

  async search(scope: EmbeddingScope, query: string, options: { config?: TextSearchConfig; limit?: number; explain?: boolean } = {}) {
    const prepared = await this.prepare(scope);
    return prepared ? prepared.search(query, options) : {
      originalQuery: query, parsed: parseKeywordQuery(query), config: options.config ?? "english", returnedCount: 0,
      results: [], matchedCount: 0, databaseWallMs: 0, plan: null, indexesUsed: [],
    };
  }
}
