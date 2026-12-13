import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { fromPrisma } from "pg-boss";
import {
  boss,
  DOCUMENT_QUEUE,
} from "../config/queue";

interface CreateEmailData {
  sha256: string;
  byteLength: number;
  originalFilename: string;
  localKey: string;
}

export class EmailRepository {
  async createEmail(data: CreateEmailData) {
    const maxAttempts = 3;

    for (let attempt = 1; ; attempt++) {
      try {
        const result = await prisma.$transaction(async (tx) => {
          // 1. Create or retrieve stored file
          const storedFile = await tx.storedFile.upsert({
            where: {
              localKey: data.localKey,
            },
            update: {},
            create: {
              sha256: data.sha256,
              byteLength: data.byteLength,
              localKey: data.localKey,
            },
          });

          // Verify existing file metadata
          if (
            storedFile.sha256 !== data.sha256 ||
            storedFile.byteLength !== data.byteLength
          ) {
            throw new Error("Stored file metadata mismatch");
          }

          // 2. Create or retrieve email
          const email = await tx.email.upsert({
            where: {
              fileId: storedFile.id,
            },
            update: {},
            create: {
              fileId: storedFile.id,
              originalFilename: data.originalFilename,
            },
          });

          // 3. Create or retrieve processing job
          const job = await tx.processingJob.upsert({
            where: {
              emailId: email.id,
            },
            update: {},
            create: {
              emailId: email.id,
              status: "QUARANTINED",
            },
          });

          if (
            job.status === "QUARANTINED" &&
            !job.queueJobId
          ) {
            // Claim the job for queueing
            const claimed = await tx.processingJob.updateMany({
              where: {
                id: job.id,
                status: "QUARANTINED",
                queueJobId: null,
              },
              data: {
                status: "QUEUED",
                queueJobId: job.id,
              },
            });

            if (claimed.count === 1) {
              const queueJobId = await boss.send(
                DOCUMENT_QUEUE,
                {
                  emailId: email.id,
                  queueJobId: job.id,
                },
                {
                  id: job.id,
                  singletonKey: email.id,
                  db: fromPrisma(tx),
                }
              );

              if (!queueJobId || queueJobId !== job.id) {
                throw new Error("Failed to schedule processing job");
              }
            }
          }

          return {
            emailId: email.id,
            fileId: storedFile.id,
            jobId: job.id,
          };
        });

        // Verify the committed record
        const job = await prisma.processingJob.findUniqueOrThrow({
          where: {
            id: result.jobId,
          },
        });

        return {
          ...result,
          status: job.status,
        };
      } catch (error) {
        const retryable =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          ["P2002", "P2034"].includes(error.code);

        if (!retryable || attempt >= maxAttempts) {
          throw error;
        }
      }
    }
  }

  async findByHash(sha256: string) {
    return prisma.storedFile.findFirst({
      where: {
        sha256,
        email: {
          isNot: null,
        },
      },
      include: {
        email: {
          include: {
            job: true,
          },
        },
      },
    });
  }

  async getProcessingStatus(emailId: string) {
    return prisma.processingJob.findUnique({
      where: {
        emailId,
      },
      select: {
        id: true,
        emailId: true,
        status: true,
        error: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }
}
