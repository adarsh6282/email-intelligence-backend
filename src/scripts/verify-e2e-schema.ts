import { workspaceProfile } from "../config/workspace-profile";
import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { EmbeddingRepository } from "../repositories/embedding.repository";

async function main() {
  if (workspaceProfile !== "e2e") throw new Error("Set EMAIL_WORKSPACE_PROFILE=e2e");
  try {
    const [target] = await prisma.$queryRaw<{ database: string; role: string }[]>`
      SELECT current_database() AS database, current_user AS role
    `;
    if (target?.database !== "email_intelligence_e2e" || target.role !== "email_e2e") {
      throw new Error("Unexpected E2E database or role");
    }
    const columns = await prisma.$queryRaw<{ table_name: string; column_name: string; data_type: string }[]>`
      SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'
    `;
    const byName = new Map(columns.map(column => [`${column.table_name}.${column.column_name}`, column.data_type]));
    const models = Object.values(Prisma.ModelName);
    const missing = models.flatMap(model => Object.values(Prisma[`${model}ScalarFieldEnum`])
      .map(field => `${model}.${field}`).filter(field => !byName.has(field)));
    if (missing.length) throw new Error("Missing application columns: " + missing.join(", "));
    const [answerIndex] = await prisma.$queryRaw<{ valid: boolean }[]>`
      SELECT EXISTS (
        SELECT FROM pg_indexes i JOIN pg_index p
          ON p.indexrelid = to_regclass(format('%I.%I', i.schemaname, i.indexname))
        WHERE i.schemaname = 'public' AND i.tablename = 'AnswerRun' AND p.indisvalid AND p.indisunique
          AND i.indexdef LIKE '%("emailId", "evidenceRevision", "questionHash")'
      ) AS valid
    `;
    if (byName.get("AnswerRun.claims") !== "jsonb" || !answerIndex?.valid) {
      throw new Error("Answer history schema is incompatible");
    }
    const vector = await new EmbeddingRepository().inspectSchema();
    const uploadedEmails = await prisma.email.count();
    if (uploadedEmails !== 0) throw new Error(`Expected zero uploaded emails, found ${uploadedEmails}`);
    console.log(JSON.stringify({ database: target.database, tablesVerified: models.length,
      embeddingColumn: vector.type, pgvector: vector.version, answerHistory: "verified", uploadedEmails }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : "E2E schema verification failed");
  process.exitCode = 1;
});
