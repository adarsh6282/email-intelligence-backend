import { lstat, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { QUARANTINE_DIR } from "../config/storage";
import { artifactPath } from "../config/workspace-profile";
import { calculateSHA256 } from "../utils/hash";
import type { DeletionScope } from "./email-deletion-data";

export interface LocalArtifact {
  root: string;
  parts: string[];
  kind: "file" | "directory";
  sha256?: string;
  shared?: boolean;
}

export function canonicalStoredKey(key: string, hash: string) {
  return /^[a-f0-9]{64}$/.test(hash) && (key === `emails/${hash}.eml` || key === `attachments/${hash}.bin`);
}

export async function checkedPath(root: string, parts: string[]) {
  if (parts.some(part => !part || /[. ]$/.test(part) || /[<>:"/\\|?*\x00-\x1f]/.test(part))) {
    throw new Error("Unsafe artifact path component");
  }
  let current = path.resolve(root);
  for (const [index, part] of ["", ...parts].entries()) {
    current = path.join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic link or junction: ${current}`);
    if (index === parts.length) return { path: current, stat };
    if (!stat.isDirectory()) throw new Error(`Expected a directory: ${current}`);
  }
  return null;
}

async function directories(root: string, parts: string[]) {
  const entry = await checkedPath(root, parts);
  if (!entry) return [];
  if (!entry.stat.isDirectory()) throw new Error(`Expected a directory: ${entry.path}`);
  return (await readdir(entry.path, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name);
}

export async function localArtifacts(scope: DeletionScope) {
  const emailId = scope.email.id;
  const dataRoot = artifactPath();
  const result: LocalArtifact[] = [];
  for (const file of scope.files) {
    if (!canonicalStoredKey(file.localKey, file.sha256)) {
      throw new Error(`Unexpected quarantine key for StoredFile ${file.id}`);
    }
    result.push({ root: QUARANTINE_DIR, parts: file.localKey.split("/"), kind: "file", sha256: file.sha256, shared: file.shared });
  }
  for (const type of ["chunks", "embeddings"]) {
    for (const revision of await directories(dataRoot, [type])) {
      const parts = [type, revision, emailId];
      if (await checkedPath(dataRoot, parts)) result.push({ root: dataRoot, parts, kind: "directory" });
    }
  }
  result.push({ root: dataRoot, parts: ["financial-v6", emailId], kind: "directory" });
  for (const name of await directories(dataRoot, ["table-reconciliation"])) {
    if (name.startsWith(emailId + "-") && /^\d+(?:-\d+)*$/.test(name.slice(emailId.length + 1))) {
      result.push({ root: dataRoot, parts: ["table-reconciliation", name], kind: "directory" });
    }
  }
  for (const image of scope.recoveryImages) {
    result.push({ root: dataRoot, parts: ["targeted-table-recovery", image.hash + ".png"],
      kind: "file", sha256: image.hash, shared: image.shared });
  }
  const diagnosticRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), "email-intelligence");
  for (const type of ["render-tests", "preprocessing-tests"]) {
    for (const folder of await directories(diagnosticRoot, [type])) {
      const marker = await checkedPath(diagnosticRoot, [type, folder, "metadata.json"]);
      if (!marker?.stat.isFile()) continue;
      let metadata: { attachmentId?: string; sourceSha256?: string };
      try { metadata = JSON.parse(await readFile(marker.path, "utf8")); }
      catch { continue; }
      if (scope.email.attachments.some(item => item.id === metadata?.attachmentId &&
        item.document?.sourceSha256 === metadata.sourceSha256)) {
        result.push({ root: diagnosticRoot, parts: [type, folder], kind: "directory" });
      }
    }
  }
  return result;
}

async function fileTree(root: string, parts: string[], kind: LocalArtifact["kind"]): Promise<{ files: string[]; dirs: string[] }> {
  const entry = await checkedPath(root, parts);
  if (!entry) return { files: [], dirs: [] };
  if (kind === "file" && entry.stat.isFile()) return { files: [entry.path], dirs: [] };
  if (kind !== "directory" || !entry.stat.isDirectory()) throw new Error(`Unexpected artifact type: ${entry.path}`);
  const files: string[] = [];
  const dirs: string[] = [];
  for (const child of await readdir(entry.path, { withFileTypes: true })) {
    const nested = await fileTree(root, [...parts, child.name], child.isDirectory() ? "directory" : "file");
    files.push(...nested.files);
    dirs.push(...nested.dirs);
  }
  dirs.push(entry.path);
  return { files, dirs };
}

export async function inventoryArtifact(artifact: LocalArtifact) {
  const tree = await fileTree(artifact.root, artifact.parts, artifact.kind);
  if (artifact.sha256 && !artifact.shared && tree.files[0] && await calculateSHA256(tree.files[0]) !== artifact.sha256) {
    throw new Error(`Artifact hash mismatch: ${tree.files[0]}`);
  }
  return { path: path.join(artifact.root, ...artifact.parts), status: artifact.shared ? "shared" :
    tree.files.length || tree.dirs.length ? "present" : "missing", files: tree.files, directories: tree.dirs };
}

export async function removeArtifact(artifact: LocalArtifact) {
  if (artifact.shared) return;
  const list = await inventoryArtifact(artifact);
  for (const file of list.files) {
    const entry = await checkedPath(artifact.root, path.relative(artifact.root, file).split(path.sep));
    if (!entry) continue;
    if (!entry.stat.isFile()) throw new Error(`Artifact type changed: ${file}`);
    await unlink(entry.path);
  }
  for (const directory of list.directories) {
    const entry = await checkedPath(artifact.root, path.relative(artifact.root, directory).split(path.sep));
    if (!entry) continue;
    if (!entry.stat.isDirectory()) throw new Error(`Artifact type changed: ${directory}`);
    await rmdir(entry.path);
  }
}
