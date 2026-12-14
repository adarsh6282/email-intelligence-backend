import "dotenv/config";
import { readFileSync } from "node:fs";
import path from "node:path";

const profile = process.env.EMAIL_WORKSPACE_PROFILE || "existing";
if (profile !== "existing" && profile !== "e2e") throw new Error("Unknown EMAIL_WORKSPACE_PROFILE");

export const workspaceProfile = profile;
export const e2eRoot = path.resolve(__dirname, "..", "..", ".e2e");
const artifactRoot = profile === "e2e" ? path.join(e2eRoot, "artifacts") : path.resolve(".data");

export function artifactPath(...parts: string[]) {
  return path.join(artifactRoot, ...parts);
}

export function databaseUrl() {
  if (profile === "e2e") {
    const password = readFileSync(path.join(e2eRoot, "postgres-password.txt"), "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(password)) throw new Error("Invalid E2E database password file");
    return `postgresql://email_e2e:${password}@127.0.0.1:5432/email_intelligence_e2e`;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is missing");
  return url;
}
