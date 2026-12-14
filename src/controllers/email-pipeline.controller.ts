import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { EmailPipelineRepository } from "../repositories/email-pipeline.repository";
import { PdfSourceService } from "../services/pdf-source.service";
import { answerIdSchema } from "../types/answer.types";
import { maxUploadBytes } from "../middlewares/upload.middleware";
import { workspaceProfile } from "../config/workspace-profile";

const pagination = z.strictObject({
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().min(1).max(50)).optional(),
  offset: z.string().regex(/^\d{1,5}$/).transform(Number).pipe(z.number().max(10_000)).optional(),
});
const invalid = (res: Response) => { res.status(400).json({ success: false, message: "Invalid request parameters" }); };
const unavailable = (res: Response) => { res.status(404).json({ success: false, message: "Email or evidence unavailable" }); };
const send = (res: Response, result: unknown) => {
  if (result === null) unavailable(res);
  else res.json({ success: true, data: result });
};

export function createEmailPipelineController(
  repository: Pick<EmailPipelineRepository, "list" | "details" | "pdfAttachment" | "status" | "source" | "thread"> = new EmailPipelineRepository(),
  pdfSource: Pick<PdfSourceService, "getPdf"> = new PdfSourceService(),
) {
  function scoped(work: (emailId: string, req: Request, res: Response) => Promise<void>): RequestHandler {
    return async (req, res) => {
      const emailId = answerIdSchema.safeParse(req.params.emailId);
      if (!emailId.success) return invalid(res);
      try { await work(emailId.data, req, res); }
      catch {
        if (!res.headersSent) res.status(500).json({ success: false, message: "Email data could not be read" });
      }
    };
  }
  const list: RequestHandler = async (req, res) => {
    const query = pagination.safeParse(req.query);
    if (!query.success) return invalid(res);
    try { send(res, { ...await repository.list(query.data.limit ?? 20, query.data.offset ?? 0), maxUploadBytes, workspaceProfile }); }
    catch { res.status(500).json({ success: false, message: "Email list could not be read" }); }
  };
  return {
    list,
    details: scoped(async (emailId, _, res) => { send(res, await repository.details(emailId)); }),
    status: scoped(async (emailId, _, res) => { send(res, await repository.status(emailId)); }),
    source: scoped(async (emailId, req, res) => {
      const id = answerIdSchema.safeParse(req.params.sourceId);
      if (!id.success) return invalid(res);
      send(res, await repository.source(emailId, id.data));
    }),
    thread: scoped(async (emailId, req, res) => {
      const id = answerIdSchema.safeParse(req.params.segmentId);
      if (!id.success) return invalid(res);
      send(res, await repository.thread(emailId, id.data));
    }),
    pdf: scoped(async (emailId, req, res) => {
      const id = answerIdSchema.safeParse(req.params.attachmentId);
      if (!id.success) return invalid(res);
      const document = await repository.pdfAttachment(emailId, id.data);
      if (!document) return unavailable(res);
      const pdf = await pdfSource.getPdf(emailId);
      if (pdf.attachmentId !== id.data || pdf.sha256 !== document.sourceSha256) return unavailable(res);
      res.set({ "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="document.pdf"',
        "X-Content-Type-Options": "nosniff" });
      res.send(Buffer.from(pdf.bytes));
    }),
  };
}
