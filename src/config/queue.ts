import "dotenv/config";
import { PgBoss } from "pg-boss";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is missing");
}

export const DOCUMENT_QUEUE = "document-processing";
export const FAILED_QUEUE = "document-processing-failed";

export const boss = new PgBoss({
  connectionString,
  schema: "pgboss",
});

boss.on("error", (error) => {
  console.error("Queue error:", error);
});

export const initializeQueue = async (): Promise<void> => {
  await boss.start();

  await boss.createQueue(FAILED_QUEUE);

  await boss.createQueue(DOCUMENT_QUEUE, {
    policy: "exclusive",
    retryLimit: 2,
    retryDelay: 15,
    retryBackoff: true,
    heartbeatSeconds: 90,
    expireInSeconds: 21600,
    deadLetter: FAILED_QUEUE,
  });
  await boss.updateQueue(DOCUMENT_QUEUE, { retryLimit: 2, retryDelay: 15, retryBackoff: true, heartbeatSeconds: 90 });

  console.log("pg-boss initialized successfully");
};
