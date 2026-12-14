import { copyFile, mkdtemp, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { EMAILS_DIR, initializeStorage } from "../config/storage";
import { workspaceProfile } from "../config/workspace-profile";
import { MalwareService } from "../services/malware.service";
import { calculateSHA256 } from "../utils/hash";

async function main() {
  if (workspaceProfile !== "e2e") throw new Error("Set EMAIL_WORKSPACE_PROFILE=e2e");
  const fixture = path.resolve(__dirname, "../../tests/fixtures/synthetic/renewal-ticket.eml");
  const hash = await calculateSHA256(fixture);
  initializeStorage();
  const staging = await mkdtemp(path.join(EMAILS_DIR, "clamav-check-"));
  const file = path.join(staging, hash + ".eml");
  try {
    await copyFile(fixture, file);
    const receipt = await new MalwareService().scan(file, hash);
    console.log(JSON.stringify({ quarantine: EMAILS_DIR, outcome: receipt.outcome, engine: receipt.engine }, null, 2));
    if (receipt.outcome !== "CLEAN") throw new Error(receipt.detail);
  } finally {
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(staging);
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "ClamAV preflight failed");
  process.exitCode = 1;
});
