import {
  boss,
  DOCUMENT_QUEUE,
  FAILED_QUEUE,
  initializeQueue,
} from "../config/queue";

import { prisma, connectDB } from "../config/database";
import { initializeStorage } from "../config/storage";

import { createDocumentPipeline } from "../dependencyHandlers/document-pipeline.dependency";
import { preparationStates } from "../services/document-processing.service";
import { PipelineBusy, withPipelineLease } from "../services/document-pipeline.service";
import { supplementalCheckpoint } from "../config/chunking";

interface DocumentJobData {
  emailId: string;
  queueJobId?: string;
}

const pipeline = createDocumentPipeline();
const shutdown = new AbortController();

const startWorker = async () => {
  await connectDB();

  initializeStorage();

  await initializeQueue();

  // Process uploaded emails
  await boss.work<DocumentJobData>(
    DOCUMENT_QUEUE,
    {
      batchSize: 1,
      includeMetadata: true,
    },
    async ([job]) => {
      if (!job) return;

      const result = await pipeline.run(job.data.emailId, job.id, AbortSignal.any([job.signal, shutdown.signal]));
      console.log("Processing result:", job.id, result.status);
    }
  );

  // Handle jobs that permanently fail
  await boss.work<DocumentJobData>(
    FAILED_QUEUE,
    async ([job]) => {
      if (!job?.data.queueJobId) return;
      const identity = { emailId: job.data.emailId, queueJobId: job.data.queueJobId };
      const preparing = preparationStates.filter(state => state !== "READY");
      try {
        await withPipelineLease(identity.emailId, job.signal, async () => {
          await prisma.$transaction([
            prisma.processingJob.updateMany({ where: { ...identity, status: { in: preparing }, error: null },
              data: { status: "FAILED", error: "PIPELINE_CHECKPOINT_FAILED" } }),
            prisma.processingJob.updateMany({ where: { ...identity, status: "UPLOADING_TO_S3" },
              data: { status: "FAILED", error: "S3 transfer failed" } }),
            prisma.processingJob.updateMany({ where: { ...identity, status: { in: ["QUEUED", "SCANNING"] } },
              data: { status: "FAILED", error: "Document processing failed" } }),
            prisma.processingJob.updateMany({ where: { ...identity, status: { in: preparing },
              OR: [{ error: null }, { error: { not: supplementalCheckpoint } }] }, data: { status: "FAILED" } }),
          ]);
        });
      } catch (error) {
        if (!(error instanceof PipelineBusy)) throw error;
      }
    }
  );

  console.log("Document worker is running");
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      shutdown.abort();
      void boss.stop({ graceful: true, timeout: 30_000 }).finally(() => prisma.$disconnect());
    });
  }
};

startWorker().catch((error) => {
  console.error("Worker startup failed:", error);
  process.exit(1);
});
