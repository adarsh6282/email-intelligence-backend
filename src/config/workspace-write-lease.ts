import { Client } from "pg";
import { databaseUrl } from "./workspace-profile";

export const workspaceWriteLock = "email-to-answer:workspace-writes";

export async function withWorkspaceWriteLease<T>(exclusive: boolean, work: (signal: AbortSignal) => Promise<T>) {
  const connection = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000, query_timeout: 5000 });
  const lost = new AbortController();
  connection.on("error", error => lost.abort(error));
  connection.on("end", () => lost.abort());
  try {
    await connection.connect();
    const statement = exclusive
      ? "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked"
      : "SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS locked";
    const { rows } = await connection.query<{ locked: boolean }>(statement, [workspaceWriteLock]);
    if (!rows[0]?.locked) throw new Error(exclusive
      ? "An upload, worker, or maintenance operation is active. Stop the API and worker before deleting."
      : "Workspace maintenance is active. Retry the upload after it finishes.");
    lost.signal.throwIfAborted();
    return await work(lost.signal);
  } finally {
    await connection.end();
  }
}
