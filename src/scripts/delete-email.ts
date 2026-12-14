import { parseArgs } from "node:util";
import { DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { PgBoss } from "pg-boss";
import { prisma } from "../config/database";
import { originalObjectKey, s3, S3_BUCKET } from "../config/s3";
import { databaseUrl, workspaceProfile } from "../config/workspace-profile";
import { withWorkspaceWriteLease } from "../config/workspace-write-lease";
import { answerIdSchema } from "../types/answer.types";
import { assertDeletionDatabase, deletionScope, emailRecordOperations, queueRecords,
  removeQueueRecords, type DeletionScope } from "../services/email-deletion-data";
import { canonicalStoredKey, inventoryArtifact, localArtifacts, removeArtifact } from "../services/email-deletion-files";

function objectPlan(scope: DeletionScope) {
  return scope.files.flatMap(file => {
    if (!file.s3Bucket && !file.s3Key && !file.s3Version) return [];
    const candidate = {
      bucket: file.s3Bucket, key: file.s3Key, version: file.s3Version, sha256: file.sha256, byteLength: file.byteLength,
    };
    const status = file.shared || file.sharedObject ? "shared" :
      candidate.bucket === S3_BUCKET && candidate.key === originalObjectKey(file.localKey) &&
      canonicalStoredKey(file.localKey, file.sha256) && candidate.version && candidate.version !== "null"
        ? "eligible" : "unverified";
    return [{ ...candidate, status }];
  });
}

async function removeObject(object: ReturnType<typeof objectPlan>[number], signal: AbortSignal) {
  if (object.status !== "eligible" || !object.bucket || !object.key || !object.version) return;
  const input = { Bucket: object.bucket, Key: object.key, VersionId: object.version };
  const head = await s3.send(new HeadObjectCommand({ ...input, ChecksumMode: "ENABLED" }), { abortSignal: signal });
  if (head.VersionId !== object.version || head.ContentLength !== object.byteLength ||
      head.ChecksumSHA256 !== Buffer.from(object.sha256, "hex").toString("base64")) {
    throw new Error("The exact S3 object version did not match the stored file checksum and size.");
  }
  await s3.send(new DeleteObjectCommand(input), { abortSignal: signal });
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function inspectOrDelete(emailId: string, confirm: boolean, deleteS3: boolean, signal: AbortSignal) {
  let queueClient: PgBoss | undefined;
  try {
    const cleanup = await prisma.$transaction(async tx => {
      await assertDeletionDatabase(tx);
      const scope = await deletionScope(tx, emailId);
      const queue = await queueRecords(tx, scope, confirm);
      const operations = emailRecordOperations(tx, scope);
      const counts = Object.fromEntries(await Promise.all(operations.map(async item => [item.name, await item.count()])));
      const artifacts = await localArtifacts(scope);
      const local = await Promise.all(artifacts.map(inventoryArtifact));
      const objects = objectPlan(scope);
      console.log(JSON.stringify({
        mode: confirm ? "confirm" : "dry-run", database: "Email-Intelligence",
        email: scope.email, records: counts, queue,
        files: scope.files, local, s3: { requested: deleteS3, objects },
      }, null, 2));
      if (!confirm) return null;

      signal.throwIfAborted();
      if (queue.length) {
        if (queue.some(item => item.state === "active")) {
          throw new Error("A target pg-boss job is active. Stop the worker and wait until the job leaves the active state.");
        }
        queueClient = new PgBoss({ connectionString: databaseUrl(), schema: "pgboss", migrate: false,
          createSchema: false, supervise: false, schedule: false, registerInstance: false, useListenNotify: false });
        queueClient.on("error", error => console.error("pg-boss:", message(error)));
        await queueClient.start();
        await removeQueueRecords(tx, queueClient, queue);
      }
      for (const item of operations) {
        signal.throwIfAborted();
        const result = await item.remove();
        if (result.count !== counts[item.name] || await item.count() !== 0) {
          throw new Error(`The ${item.name} inventory changed or records remain. Rolling back the deletion.`);
        }
      }
      if ((await queueRecords(tx, scope)).length) throw new Error("Target queue records remain. Rolling back the deletion.");
      signal.throwIfAborted();
      return { scope, artifacts, objects, operations: counts, queue: queue.length };
    }, { isolationLevel: "Serializable", timeout: 120_000 });

    if (!cleanup) return;
    try {
      signal.throwIfAborted();
      const [remaining, jobs] = await Promise.all([
        Promise.all(emailRecordOperations(prisma, cleanup.scope).map(async item => ({ table: item.name, count: await item.count() }))),
        queueRecords(prisma, cleanup.scope),
      ]);
      if (remaining.some(item => item.count > 0) || jobs.length) throw new Error("Target records remain after commit.");
    } catch (error) {
      throw new Error(`Database deletion committed, but read-back verification failed. Local and S3 cleanup were skipped. ${message(error)}`);
    }
    console.log(JSON.stringify({ database: "committed and verified", removed: cleanup.operations, removedQueueJobs: cleanup.queue }));
    const failures: { type: string; target: string; message: string }[] = [];
    for (const artifact of cleanup.artifacts) {
      if (artifact.shared) continue;
      try { signal.throwIfAborted(); await removeArtifact(artifact); }
      catch (error) {
        failures.push({ type: "filesystem", target: [artifact.root, ...artifact.parts].join("/"), message: message(error) });
      }
    }
    if (deleteS3) {
      for (const object of cleanup.objects) {
        if (object.status === "shared") continue;
        const target = `s3://${object.bucket}/${object.key} (version ${object.version})`;
        try {
          signal.throwIfAborted();
          if (object.status === "unverified") throw new Error("Stored S3 bucket, key or version could not be verified.");
          await removeObject(object, signal);
        } catch (error) { failures.push({ type: "S3", target, message: message(error) }); }
      }
    }
    if (failures.length) {
      console.error(JSON.stringify({ database: "committed", cleanupFailures: failures }, null, 2));
      process.exitCode = 1;
    } else {
      console.log(deleteS3 ? "Local and eligible S3 cleanup completed." : "Local cleanup completed. S3 versions retained.");
    }
  } finally {
    await queueClient?.stop();
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { "dry-run": { type: "boolean" }, confirm: { type: "boolean" },
      "delete-s3": { type: "boolean" } },
  });
  if (positionals.length !== 1 || Boolean(values["dry-run"]) === Boolean(values.confirm) ||
      (values["delete-s3"] && !values.confirm)) {
    throw new Error("Usage: delete-email.ts <email UUID> (--dry-run | --confirm [--delete-s3])");
  }
  if (workspaceProfile !== "existing") throw new Error("Email deletion is only available in the existing workspace profile.");
  const id = answerIdSchema.parse(positionals[0]).toLowerCase();
  if (values.confirm) {
    await withWorkspaceWriteLease(true, signal => inspectOrDelete(id, true, Boolean(values["delete-s3"]), signal));
  } else {
    await inspectOrDelete(id, false, false, new AbortController().signal);
  }
}

void main().catch(error => {
  console.error(message(error));
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
