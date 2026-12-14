import "dotenv/config";
import path from "node:path";
import fs from "node:fs";
import { e2eRoot, workspaceProfile } from "./workspace-profile";

const quarantineDir = workspaceProfile === "e2e" ? path.join(e2eRoot, "quarantine") : process.env.QUARANTINE_DIR;

if (!quarantineDir) {
  throw new Error("QUARANTINE_DIR is missing");
}

export const QUARANTINE_DIR = path.resolve(quarantineDir);

export const INCOMING_DIR = path.join(
  QUARANTINE_DIR,
  "incoming"
);

export const EMAILS_DIR = path.join(
  QUARANTINE_DIR,
  "emails"
);

export const ATTACHMENTS_DIR = path.join(
  QUARANTINE_DIR,
  "attachments"
);

export const initializeStorage = (): void => {
  const directories = [
    QUARANTINE_DIR,
    INCOMING_DIR,
    EMAILS_DIR,
    ATTACHMENTS_DIR,
  ];

  for (const directory of directories) {
    fs.mkdirSync(directory, { recursive: true });
  }

  console.log("Quarantine storage initialized");
};
