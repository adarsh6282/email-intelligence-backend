import { fromPrisma, type PgBoss } from "pg-boss";
import { Prisma } from "../generated/prisma/client";
import { DOCUMENT_QUEUE, FAILED_QUEUE } from "../config/queue";

type Db = Prisma.TransactionClient;
const queues = [DOCUMENT_QUEUE, FAILED_QUEUE];

export async function assertDeletionDatabase(db: Db) {
  const [row] = await db.$queryRaw<{ database: string }[]>`SELECT current_database() AS database`;
  if (row?.database !== "Email-Intelligence") throw new Error("Email deletion requires the original Email-Intelligence database.");
}

export async function deletionScope(db: Db, emailId: string) {
  const email = await db.email.findUnique({
    where: { id: emailId }, select: {
      id: true, fileId: true, subject: true, originalFilename: true, job: { select: { id: true, queueJobId: true, status: true } },
      attachments: { select: { id: true, fileId: true, filename: true, document: { select: { id: true, sourceSha256: true } } } },
    },
  });
  if (!email) throw new Error(`Email ${emailId} was not found.`);
  const documents = email.attachments.flatMap(item => item.document ? [item.document] : []);
  const documentIds = documents.map(item => item.id);
  const fileIds = [...new Set([email.fileId, ...email.attachments.map(item => item.fileId)])];
  const records = await db.storedFile.findMany({
    where: { id: { in: fileIds } }, select: {
      id: true, sha256: true, byteLength: true, localKey: true, s3Bucket: true, s3Key: true, s3Version: true,
      email: { select: { id: true } },
      attachments: { where: { emailId: { not: emailId } }, select: { id: true }, take: 1 },
      _count: { select: { scanReceipts: true } },
    },
  });
  const files = await Promise.all(records.map(async record => {
    const shared = Boolean(record.email && record.email.id !== emailId) || record.attachments.length > 0;
    const sharedObject = Boolean(record.s3Bucket && record.s3Key && await db.storedFile.findFirst({
      where: { id: { not: record.id }, s3Bucket: record.s3Bucket, s3Key: record.s3Key }, select: { id: true },
    }));
    const { email: _email, attachments: _attachments, _count, ...file } = record;
    return { ...file, scanReceipts: _count.scanReceipts, shared, sharedObject };
  }));

  const recoveries = await db.pageRecovery.findMany({
    where: { page: { documentId: { in: documentIds } } }, select: { metadata: true },
  });
  const hashes = new Set<string>();
  for (const { metadata } of recoveries) {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
    const hash = metadata.originalImageSha256;
    if (metadata.revision === "targeted-table-recovery-v1" && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)) hashes.add(hash);
  }
  const recoveryImages = await Promise.all([...hashes].map(async hash => {
    const shared = Boolean(await db.pageRecovery.findFirst({
      where: { page: { documentId: { notIn: documentIds } }, metadata: { path: ["originalImageSha256"], equals: hash } },
      select: { id: true },
    }));
    return { hash, shared };
  }));
  const crossDocumentPages = await db.documentPage.count({
    where: { documentId: { notIn: documentIds }, extractionBatch: { documentId: { in: documentIds } } },
  });
  if (crossDocumentPages) throw new Error("An unrelated document page references a target extraction batch.");
  return { email, documents, documentIds, files, recoveryImages };
}

export type DeletionScope = Awaited<ReturnType<typeof deletionScope>>;

export function emailRecordOperations(db: Db, scope: DeletionScope) {
  const emailId = scope.email.id;
  const documentId = { in: scope.documentIds };
  const fileId = { in: scope.files.filter(file => !file.shared).map(file => file.id) };
  const orphanFile = { id: fileId, email: { is: null }, attachments: { none: {} } };
  // Certify the relational deletes before removing their parent rows.
  return [
    operation("AnswerRun", db.answerRun, { emailId }),
    operation("ChunkEmbedding", db.chunkEmbedding, { Chunk: { documentId } }),
    operation("Chunk", db.chunk, { documentId }),
    operation("ValidationRun", db.validationRun, { documentId }),
    operation("PageVisualExtraction", db.pageVisualExtraction, { page: { documentId } }),
    operation("PageRecovery", db.pageRecovery, { page: { documentId } }),
    operation("TableContinuation", db.tableContinuation, { documentId }),
    operation("FinancialCell", db.financialCell, { sourceUnit: { batch: { documentId } } }),
    operation("SourceUnit", db.sourceUnit, { batch: { documentId } }),
    operation("DocumentPage", db.documentPage, { documentId }),
    operation("ExtractionBatch", db.extractionBatch, { documentId }),
    operation("Document", db.document, { id: documentId }),
    operation("EmailThreadSegment", db.emailThreadSegment, { emailId }),
    operation("ProcessingJob", db.processingJob, { emailId }),
    operation("Attachment", db.attachment, { emailId }),
    operation("Email", db.email, { id: emailId }),
    operation("ScanReceipt", db.scanReceipt, { fileId }),
    {
      name: "StoredFile",
      count: () => db.storedFile.count({ where: { id: fileId } }),
      remove: () => db.storedFile.deleteMany({ where: orphanFile }),
    },
  ];
}

function operation<Where>(name: string, model: {
  count: (args: { where: Where }) => Promise<number>;
  deleteMany: (args: { where: Where }) => Promise<{ count: number }>;
}, where: Where) {
  return { name, count: () => model.count({ where }), remove: () => model.deleteMany({ where }) };
}

export interface QueueRecord { id: string; name: string; state: string; payloadEmailId: string | null }

export async function queueRecords(db: Db, scope: DeletionScope, lock = false): Promise<QueueRecord[]> {
  const [row] = await db.$queryRaw<{ present: boolean }[]>`SELECT to_regclass('pgboss.job') IS NOT NULL AS present`;
  if (!row?.present) return [];
  const emailId = scope.email.id;
  const jobId = scope.email.job?.queueJobId ?? scope.email.job?.id ?? null;
  const records = await db.$queryRaw<QueueRecord[]>`
    SELECT id, name, state::text, data->>'emailId' AS "payloadEmailId"
    FROM pgboss.job
    WHERE name IN (${Prisma.join(queues)})
      AND (data->>'emailId' = ${emailId} OR singleton_key = ${emailId} OR id = ${jobId}::uuid)
    ORDER BY name, id
    ${lock ? Prisma.sql`FOR UPDATE NOWAIT` : Prisma.empty}
  `;
  if (records.some(record => record.payloadEmailId && record.payloadEmailId !== emailId)) {
    throw new Error("A matching pg-boss job identifies a different email. Resolve the conflict before deletion.");
  }
  return records;
}

export async function removeQueueRecords(db: Db, client: Pick<PgBoss, "deleteJob">, records: QueueRecord[]) {
  if (records.some(record => record.state === "active")) {
    throw new Error("A target pg-boss job is active. Stop the worker and wait for the job to leave the active state.");
  }
  for (const name of queues) {
    const ids = records.filter(record => record.name === name).map(record => record.id);
    if (!ids.length) continue;
    const result = await client.deleteJob(name, ids, { db: fromPrisma(db) });
    if (result.affected !== ids.length) throw new Error(`pg-boss deletion count changed for ${name}`);
  }
}
