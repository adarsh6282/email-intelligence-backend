import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { answerSettings } from "../config/answer";
import { AnswerInputError, AnswerNotFound, AnswerService } from "../services/answer.service";
import { answerIdSchema, questionSchema } from "../types/answer.types";

const askBody = z.strictObject({ question: questionSchema });
const pagination = z.strictObject({
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().min(1).max(50)).optional(),
  offset: z.string().regex(/^\d{1,5}$/).transform(Number).pipe(z.number().max(10_000)).optional(),
});
const hash = (value: string) => createHash("sha256").update(value).digest();
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export const localAnswerAccess: RequestHandler = (req, res, next) => {
  const token = process.env.LOCAL_ANSWER_API_TOKEN;
  if (process.env.NODE_ENV === "production" || !token || token.length < 32 || !loopback.has(req.socket.remoteAddress ?? "")) {
    res.status(404).json({ message: "Route not found" });
    return;
  }
  const supplied = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!supplied || !timingSafeEqual(hash(supplied), hash(token))) {
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(401).json({ message: "Local answer API authorization required" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  next();
};

function scopedEmail(req: Request) {
  const parsed = answerIdSchema.safeParse(req.params.emailId);
  if (!parsed.success) throw new AnswerInputError("Invalid email ID");
  return parsed.data;
}

function safeError(res: Response, error: unknown) {
  if (res.destroyed || res.headersSent) return;
  if (error instanceof AnswerInputError) res.status(400).json({ message: error.message });
  else if (error instanceof AnswerNotFound) res.status(404).json({ message: "Email document or answer unavailable" });
  else if (error instanceof DOMException && error.name === "TimeoutError") res.status(504).json({ message: "Answer request timed out" });
  else {
    console.error("Answer API request failed");
    res.status(500).json({ message: "Answer request failed" });
  }
}

async function boundedRead<T>(read: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("Answer request timed out", "TimeoutError")), answerSettings.timeoutMs);
  });
  try { return await Promise.race([read, timeout]); }
  finally { clearTimeout(timer); }
}

export function createAnswerController(service: Pick<AnswerService, "ask" | "history" | "detail"> = new AnswerService()) {
  const ask: RequestHandler = async (req, res) => {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(); };
    res.once("close", onClose);
    try {
      const emailId = scopedEmail(req);
      const parsed = askBody.safeParse(req.body);
      if (!parsed.success) throw new AnswerInputError("Supply a JSON object containing a question of at most 512 characters");
      const { response } = await service.ask(emailId, parsed.data.question, { signal: abort.signal });
      if (abort.signal.aborted || res.destroyed) return;
      const code = response.failureCode === "BUSY" ? 429 : response.failureCode === "TIMEOUT" ? 504 :
        response.failureCode === "MODEL_UNAVAILABLE" ? 503 : response.status === "FAILED" ? 500 : 200;
      res.status(code).json(response);
    } catch (error) { safeError(res, error); }
    finally { res.off("close", onClose); }
  };
  const history: RequestHandler = async (req, res) => {
    try {
      const emailId = scopedEmail(req);
      const parsed = pagination.safeParse(req.query);
      if (!parsed.success) throw new AnswerInputError("Invalid answer pagination");
      const page = await boundedRead(service.history(emailId, parsed.data.limit ?? 20, parsed.data.offset ?? 0));
      if (!page) throw new AnswerNotFound();
      if (!res.destroyed) res.json(page);
    } catch (error) { safeError(res, error); }
  };
  const detail: RequestHandler = async (req, res) => {
    try {
      const emailId = scopedEmail(req);
      const id = answerIdSchema.safeParse(req.params.answerId);
      if (!id.success) throw new AnswerInputError("Invalid answer ID");
      const answer = await boundedRead(service.detail(emailId, id.data));
      if (!answer) throw new AnswerNotFound();
      if (!res.destroyed) res.json(answer);
    } catch (error) { safeError(res, error); }
  };
  return { ask, history, detail };
}
