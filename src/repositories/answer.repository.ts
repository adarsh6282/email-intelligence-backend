import { randomUUID } from "node:crypto";
import { prisma } from "../config/database";
import type { AnswerRun, Prisma } from "../generated/prisma/client";
import { answerPayloadSchema, type AnswerPayload, type AnswerResponse, type AnswerRevision } from "../types/answer.types";
import { canonical, sha256 } from "../utils/financial-v6-evidence";

export interface AnswerDocument {
  emailId: string;
  documentId: string;
  attachmentId: string;
  sourceSha256: string;
  filename: string | null;
}
interface SourceIds { units: string[]; segments: string[]; financial: string[]; visuals: string[] }

export const answerCacheRevision = (revision: AnswerRevision) => sha256(canonical(revision));

export function readAnswerPayload(row: AnswerRun, scope: AnswerDocument): AnswerPayload {
  const payload = answerPayloadSchema.parse(row.claims);
  const { checksum, ...data } = payload;
  const { response, revision } = data;
  if (checksum !== sha256(canonical(data)) || row.emailId !== scope.emailId || response.emailId !== scope.emailId ||
      revision.documentId !== scope.documentId || revision.attachmentId !== scope.attachmentId ||
      revision.sourceSha256 !== scope.sourceSha256 || row.question !== response.question ||
      row.questionHash !== sha256(row.question) || answerCacheRevision(revision) !== row.evidenceRevision ||
      response.answerId !== row.id || (response.status === "FAILED") !== !!row.failedAt ||
      response.citations.some(citation => citation.documentId !== scope.documentId || citation.attachmentId !== scope.attachmentId)) {
    throw new Error("Stored answer failed scope or integrity verification");
  }
  return payload;
}

export class AnswerRepository {
  async document(emailId: string): Promise<AnswerDocument | null> {
    const documents = await prisma.document.findMany({
      where: { attachment: { emailId } }, take: 2,
      select: { id: true, attachmentId: true, sourceSha256: true, filename: true, attachment: { select: { filename: true } } },
    });
    if (documents.length !== 1) return null;
    const doc = documents[0];
    return { emailId, documentId: doc.id, attachmentId: doc.attachmentId, filename: doc.filename ?? doc.attachment.filename,
      sourceSha256: doc.sourceSha256 };
  }

  async sources(scope: AnswerDocument, ids: SourceIds, financialRevision: string, includeCurrentThread = false) {
    const batch = { documentId: scope.documentId, status: "COMPLETE" as const, normalizationVersion: "normalization-v1" };
    const [units, segments, financial, visuals] = await Promise.all([
      prisma.sourceUnit.findMany({ where: { id: { in: ids.units }, batch },
        select: { id: true, batchId: true, type: true, label: true, parentSourceKey: true, rawText: true, pageNumbers: true,
          provenanceJson: true, needsReview: true, reviewReasons: true, batch: { select: { documentId: true, rawSha256: true } } } }),
      prisma.emailThreadSegment.findMany({ where: { emailId: scope.emailId, revision: "thread-v1", OR: [
        { id: { in: ids.segments } }, ...(includeCurrentThread ? [{ type: "CURRENT_MESSAGE" as const }] : []),
      ] }, take: 64, select: { id: true, emailId: true, type: true, rawText: true, sourceSha256: true, needsReview: true,
        reviewReasons: true, sourceStart: true, sourceEnd: true, email: { select: { bodyText: true } } } }),
      prisma.financialCell.findMany({ where: { sourceUnitId: { in: ids.financial }, revision: financialRevision, sourceUnit: { batch } } }),
      prisma.pageVisualExtraction.findMany({ where: { id: { in: ids.visuals }, status: "COMPLETE", page: { documentId: scope.documentId } },
        select: { id: true, rawSha256: true, sourceSha256: true, page: { select: { documentId: true, pageNumber: true } } } }),
    ]);
    return { units, financial, visuals, segments: segments.flatMap(({ email, sourceStart, sourceEnd, ...segment }) => {
      const body = email.bodyText;
      return body !== null && sourceStart >= 0 && sourceEnd > sourceStart && sourceEnd <= body.length &&
        sha256(body) === segment.sourceSha256 && body.slice(sourceStart, sourceEnd) === segment.rawText ? [segment] : [];
    }) };
  }

  async cached(scope: AnswerDocument, question: string, revision: AnswerRevision) {
    const row = await prisma.answerRun.findUnique({ where: { emailId_evidenceRevision_questionHash: {
      emailId: scope.emailId, evidenceRevision: answerCacheRevision(revision), questionHash: sha256(question),
    } } });
    return row && !row.failedAt ? readAnswerPayload(row, scope).response : null;
  }

  async persist(scope: AnswerDocument, response: AnswerResponse, revision: AnswerRevision, signal?: AbortSignal) {
    const id = randomUUID();
    const data = { version: 1 as const, revision, response: { ...response, answerId: id } };
    const payload = answerPayloadSchema.parse({ ...data, checksum: sha256(canonical(data)) });
    const record = { id, emailId: scope.emailId, question: response.question, questionHash: sha256(response.question),
      evidenceRevision: answerCacheRevision(revision), claims: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue,
      failedAt: response.status === "FAILED" ? new Date() : null };
    const stored = await prisma.$transaction(async tx => {
      signal?.throwIfAborted();
      const { count } = await tx.answerRun.createMany({ data: record, skipDuplicates: true });
      const row = await tx.answerRun.findUniqueOrThrow({ where: { emailId_evidenceRevision_questionHash: {
        emailId: record.emailId, evidenceRevision: record.evidenceRevision, questionHash: record.questionHash,
      } } });
      const decoded = readAnswerPayload(row, scope);
      if (count === 1 && canonical(decoded) !== canonical(payload)) throw new Error("Answer differs inside persistence transaction");
      if (decoded.response.status === "FAILED" && !record.failedAt) throw new Error("Successful answer collided with a failed run");
      signal?.throwIfAborted();
      return decoded;
    });
    const committed = await prisma.answerRun.findFirstOrThrow({ where: { id: stored.response.answerId!, emailId: scope.emailId } });
    const verified = readAnswerPayload(committed, scope);
    if (canonical(verified) !== canonical(stored)) throw new Error("Committed answer differs from transaction result");
    return verified.response;
  }

  private historyScope(scope: AnswerDocument): Prisma.AnswerRunWhereInput {
    return { emailId: scope.emailId, AND: [
      { claims: { path: ["version"], equals: 1 } },
      { claims: { path: ["revision", "documentId"], equals: scope.documentId } },
      { claims: { path: ["revision", "sourceSha256"], equals: scope.sourceSha256 } },
      { claims: { path: ["revision", "attachmentId"], equals: scope.attachmentId } },
    ] };
  }

  async history(scope: AnswerDocument, limit: number, offset: number) {
    const rows = await prisma.answerRun.findMany({ where: this.historyScope(scope),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: offset, take: limit + 1 });
    return { answers: rows.slice(0, limit).map(row => ({ ...readAnswerPayload(row, scope).response, createdAt: row.createdAt })),
      nextOffset: rows.length > limit ? offset + limit : null };
  }

  async detail(scope: AnswerDocument, answerId: string) {
    const row = await prisma.answerRun.findFirst({ where: { ...this.historyScope(scope), id: answerId } });
    return row ? readAnswerPayload(row, scope).response : null;
  }
}

export type AnswerSources = Awaited<ReturnType<AnswerRepository["sources"]>>;
