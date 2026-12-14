import { prisma } from "../config/database";
import { chunkingConfig, isSupplementalChunkRevision } from "../config/chunking";
import { answerIdSchema } from "../types/answer.types";
import { EmbeddingIndexingService } from "./embedding-indexing.service";

const cleanStates = ["STORED", "SCANNED_CLEAN", "READY"] as const;
type CleanState = typeof cleanStates[number];
type ReadyCandidate = { job: { queueJobId: string | null; status: string } | null; documentId: string | null };

class ReadinessRepository {
  async candidate(emailId: string): Promise<ReadyCandidate> {
    const job = await prisma.processingJob.findUnique({ where: { emailId }, select: { queueJobId: true, status: true } });
    if (!job || !cleanStates.some(state => state === job.status)) return { job, documentId: null };
    const documents = await prisma.document.findMany({ where: { attachment: { emailId } }, take: 2,
      select: { id: true, chunks: { select: { id: true }, take: 1 } } });
    return { job, documentId: documents.length === 1 && documents[0].chunks.length ? documents[0].id : null };
  }

  async markReady(emailId: string, queueJobId: string | null, status: CleanState, documentId: string, revision: string) {
    const changed = await prisma.processingJob.updateMany({
      where: { emailId, queueJobId, status, email: { attachments: { some: { document: { is: {
        id: documentId, chunks: { some: { revision } },
      } } } } } },
      data: { status: "READY", error: null },
    });
    return changed.count === 1;
  }
}

export class AnswerReadinessService {
  constructor(private readonly repository = new ReadinessRepository(),
    private readonly index: Pick<EmbeddingIndexingService, "run"> = new EmbeddingIndexingService()) {}

  async inspect(rawEmailId: string, options: { queueJobId?: string; markReady?: boolean } = {}) {
    const emailId = answerIdSchema.parse(rawEmailId);
    const { job, documentId } = await this.repository.candidate(emailId);
    const status = cleanStates.find(state => state === job?.status);
    if (!job || !status || options.queueJobId !== undefined && options.queueJobId !== job.queueJobId) {
      return { status: "NOT_ELIGIBLE" as const, reason: "CLEAN_INGESTION_REQUIRED" };
    }
    if (!documentId) return { status: "PENDING" as const, reason: "PREPARED_DOCUMENT_AND_CHUNKS_REQUIRED" };

    let audit: Awaited<ReturnType<EmbeddingIndexingService["run"]>>;
    try {
      audit = await this.index.run(emailId, { verifyOnly: true, batchSize: 8 });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return { status: "PENDING" as const, reason: "COMMITTED_MANIFEST_REQUIRED" };
      }
      return { status: "BLOCKED" as const, reason: "COMMITTED_EVIDENCE_VERIFICATION_FAILED" };
    }
    if (audit.documentId !== documentId || (audit.revision !== chunkingConfig.revision && !isSupplementalChunkRevision(audit.revision)) ||
        audit.generated !== 0 || audit.inserted !== 0) {
      return { status: "BLOCKED" as const, reason: "VERIFIED_SCOPE_OR_REVISION_MISMATCH" };
    }
    if (!audit.coverage.complete || !audit.manifestPath || audit.coverage.eligible < 1 ||
        audit.coverage.eligible !== audit.coverage.verified) {
      return { status: "PENDING" as const, reason: "COMPLETE_VERIFIED_EMBEDDINGS_REQUIRED" };
    }
    const marked = options.markReady && status !== "READY" ?
      await this.repository.markReady(emailId, job.queueJobId, status, documentId, audit.revision) : false;
    if (options.markReady && status !== "READY" && !marked) {
      return { status: "BLOCKED" as const, reason: "PROCESSING_JOB_CHANGED" };
    }
    return { status: "READY" as const, marked, documentId, chunkRevision: audit.revision, verifiedEmbeddings: audit.coverage.verified };
  }
}
