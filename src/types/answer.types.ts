import { z } from "zod";

export const answerIdSchema = z.uuid();
export const questionSchema = z.string().min(1).max(512)
  .refine(text => /[\p{L}\p{N}]/u.test(text) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text),
    "Question is empty or contains a control character");
const amount = z.string().max(128);
const evidenceId = z.string().regex(/^E[1-9]\d{0,2}$/);
export const generatedClaimSchema = z.strictObject({
  text: z.string().min(1).max(1600), evidenceIds: z.array(evidenceId).min(1).max(8),
  claimType: z.enum(["NUMERIC", "NARRATIVE", "EMAIL", "CALCULATION"]),
  rawValue: amount.optional(), numericValue: amount.optional(), currency: z.string().max(3).optional(),
  scale: amount.optional(), financialYear: z.string().max(80).optional(), financialScope: z.string().max(80).optional(),
  restated: z.boolean().optional(), approximate: z.boolean().optional(),
});
export const generatedAnswerSchema = z.strictObject({
  claims: z.array(generatedClaimSchema).max(12), missingInformation: z.array(z.string().max(500)).max(12),
});
export type GeneratedClaim = z.infer<typeof generatedClaimSchema>;
export type GeneratedAnswer = z.infer<typeof generatedAnswerSchema>;

const box = z.strictObject({
  sourceUnitId: answerIdSchema, physicalPage: z.number().int().positive(), left: z.number(), top: z.number(),
  right: z.number(), bottom: z.number(), origin: z.enum(["TOPLEFT", "BOTTOMLEFT"]),
});
const offsets = z.strictObject({
  sourceUnitId: answerIdSchema.nullable(), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  offsetIn: z.enum(["SOURCE_UNIT_RAW_TEXT", "CHUNK_CONTENT"]),
});
const citationSchema = z.strictObject({
  citationId: evidenceId, chunkId: answerIdSchema.nullable(), documentId: answerIdSchema, attachmentId: answerIdSchema,
  filename: z.string().nullable(), physicalPages: z.array(z.number().int().positive()), sourceUnitIds: z.array(answerIdSchema),
  excerpt: z.string(), numericOffsets: offsets.nullable(), boundingBoxes: z.array(box),
  emailSegmentId: answerIdSchema.nullable(), financialRecordId: answerIdSchema.nullable(),
  visualExtractionId: answerIdSchema.nullable(), reviewWarnings: z.array(z.string()),
});
const verifiedClaimSchema = generatedClaimSchema.extend({
  requirementId: z.string(), needsReview: z.boolean(), independentlyVerifiedCalculationInput: z.literal(false),
});
export const answerResponseSchema = z.strictObject({
  answerId: answerIdSchema.optional(), emailId: answerIdSchema, question: questionSchema,
  status: z.enum(["SUPPORTED", "REVIEW_REQUIRED", "PARTIAL", "INSUFFICIENT_EVIDENCE", "FAILED"]),
  answer: z.string(), claims: z.array(verifiedClaimSchema), citations: z.array(citationSchema),
  missingEvidence: z.array(z.string()), warnings: z.array(z.string()), calculationAllowed: z.literal(false),
  failureCode: z.enum(["BUSY", "TIMEOUT", "CANCELLED", "RETRIEVAL_FAILED", "MODEL_UNAVAILABLE", "MODEL_OUTPUT_INVALID",
    "CONTEXT_BUDGET", "PERSISTENCE_FAILED"]).optional(),
  timings: z.strictObject({ retrievalMs: z.number().nonnegative(), generationMs: z.number().nonnegative(),
    verificationMs: z.number().nonnegative(), totalMs: z.number().nonnegative() }),
});
export type AnswerResponse = z.infer<typeof answerResponseSchema>;
export type Citation = z.infer<typeof citationSchema>;
export type VerifiedClaim = z.infer<typeof verifiedClaimSchema>;

export const answerRevisionSchema = z.strictObject({
  documentId: answerIdSchema, attachmentId: answerIdSchema, sourceSha256: z.string(),
  chunkRevision: z.string().nullable(), chunkOutputHash: z.string().nullable(), financialRevision: z.string().nullable(),
  evidenceHash: z.string(), promptVersion: z.string(), verificationVersion: z.string(),
  model: z.strictObject({ name: z.string(), digest: z.string(), contextLength: z.number(), outputTokens: z.number() }).nullable(),
  runNonce: z.uuid().nullable(),
});
export type AnswerRevision = z.infer<typeof answerRevisionSchema>;
export const answerPayloadSchema = z.strictObject({
  version: z.literal(1), revision: answerRevisionSchema, response: answerResponseSchema, checksum: z.string(),
});
export type AnswerPayload = z.infer<typeof answerPayloadSchema>;
