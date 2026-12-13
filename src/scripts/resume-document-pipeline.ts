import { prisma } from "../config/database";
import { createDocumentPipeline } from "../dependencyHandlers/document-pipeline.dependency";
import { answerIdSchema } from "../types/answer.types";

async function main() {
  if (process.argv.length !== 3) throw new Error("Supply one email ID");
  const emailId = answerIdSchema.parse(process.argv[2]);
  const job = await prisma.processingJob.findUnique({ where: { emailId }, select: { queueJobId: true } });
  if (!job?.queueJobId) throw new Error("No committed queue identity for this email");
  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());
  const result = await createDocumentPipeline().run(emailId, job.queueJobId, shutdown.signal);
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== "READY") process.exitCode = 1;
}

main().catch(() => {
  console.error("Resume stopped. Check the processing status for the last safe checkpoint.");
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
