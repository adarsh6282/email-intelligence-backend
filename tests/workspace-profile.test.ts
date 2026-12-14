import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ read: vi.fn(), fromIni: vi.fn(() => async () => ({
  accessKeyId: "test", secretAccessKey: "test",
})) }));
vi.mock("node:fs", () => ({ readFileSync: mocks.read }));
vi.mock("@aws-sdk/credential-provider-ini", () => ({ fromIni: mocks.fromIni }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  mocks.read.mockReset();
  mocks.fromIni.mockClear();
});

it("keeps the existing database, artifact root and object keys in existing mode", async () => {
  vi.stubEnv("EMAIL_WORKSPACE_PROFILE", "existing");
  vi.stubEnv("DATABASE_URL", "postgresql://existing.invalid/existing");
  vi.stubEnv("AWS_S3_BUCKET", "existing-bucket");
  vi.stubEnv("AWS_REGION", "ap-south-1");
  const profile = await import("../src/config/workspace-profile");
  const storage = await import("../src/config/s3");
  expect(profile.databaseUrl()).toBe("postgresql://existing.invalid/existing");
  expect(profile.artifactPath("chunks")).toBe(path.resolve(".data", "chunks"));
  expect(storage.originalObjectKey("emails/hash.eml")).toBe("originals/emails/hash.eml");
  expect(mocks.fromIni).not.toHaveBeenCalled();
});

it("uses only the isolated test database, quarantine, manifests and S3 profile", async () => {
  vi.stubEnv("EMAIL_WORKSPACE_PROFILE", "e2e");
  vi.stubEnv("DATABASE_URL", "postgresql://existing.invalid/existing");
  vi.stubEnv("QUARANTINE_DIR", "existing-quarantine");
  vi.stubEnv("AWS_S3_BUCKET", "existing-bucket");
  const password = "a".repeat(64);
  mocks.read.mockImplementation((filename: string) => {
    if (filename.endsWith("postgres-password.txt")) return password + "\n";
    if (filename.endsWith("s3.json")) return '{"region":"ap-south-1","bucket":"authorized-test-bucket"}';
    throw new Error("Unexpected test config file");
  });
  const profile = await import("../src/config/workspace-profile");
  const storage = await import("../src/config/storage");
  const s3 = await import("../src/config/s3");
  expect(profile.databaseUrl()).toBe(`postgresql://email_e2e:${password}@127.0.0.1:5432/email_intelligence_e2e`);
  expect(storage.QUARANTINE_DIR).toBe(path.join(profile.e2eRoot, "quarantine"));
  expect(profile.artifactPath("chunks")).toBe(path.join(profile.e2eRoot, "artifacts", "chunks"));
  expect(s3.S3_BUCKET).toBe("authorized-test-bucket");
  expect(s3.originalObjectKey("attachments/hash.bin")).toBe("e2e-assessment/originals/attachments/hash.bin");
  expect(mocks.fromIni).toHaveBeenCalledWith({ profile: "email-to-answer-e2e" });
});

it("keeps E2E startup closed when its test configuration is missing", async () => {
  vi.stubEnv("EMAIL_WORKSPACE_PROFILE", "e2e");
  vi.stubEnv("DATABASE_URL", "postgresql://existing.invalid/existing");
  vi.stubEnv("AWS_S3_BUCKET", "existing-bucket");
  mocks.read.mockImplementation(() => { throw new Error("Missing E2E test config"); });
  const profile = await import("../src/config/workspace-profile");
  expect(() => profile.databaseUrl()).toThrow("Missing E2E test config");
  await expect(import("../src/config/s3")).rejects.toThrow("Missing E2E test config");
});
