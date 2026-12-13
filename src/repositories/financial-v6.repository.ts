import { prisma } from "../config/database";
import type { Prisma } from "../generated/prisma/client";
import { canonical, financialPayload, V6, type FinancialV6Record } from "../utils/financial-v6-evidence";

export const financialScope = (emailId: string, revision: string) => ({
  revision,
  sourceUnit: { batch: { document: { attachment: { emailId } } } },
});

export function verifyImmutableRevision(expected: FinancialV6Record[], actual: FinancialV6Record[]) {
  const index = new Map(actual.map(record => [record.sourceUnitId, record]));
  if (actual.length !== expected.length || index.size !== expected.length) {
    throw new Error("Financial V6 revision conflict: different record count or duplicate coverage");
  }
  for (const record of expected) {
    if (canonical(record) !== canonical(index.get(record.sourceUnitId))) {
      throw new Error("Financial V6 revision conflict: mismatched record " + record.sourceUnitId);
    }
  }
}

export async function saveImmutableFinancialV6(tx: Prisma.TransactionClient, emailId: string, records: FinancialV6Record[], allowEmpty = false) {
  if ((!allowEmpty && !records.length) || records.some(record => record.revision !== V6) ||
      new Set(records.map(record => record.sourceUnitId)).size !== records.length) {
    throw new Error("Financial V6 requires a nonempty, unique set of V6 records");
  }
  const where = financialScope(emailId, V6);
  const existing = await tx.financialCell.findMany({ where });
  if (existing.length) {
    verifyImmutableRevision(records, existing.map(financialPayload));
    return { created: 0, reused: existing.length };
  }

  let created = 0;
  for (let offset = 0; offset < records.length; offset += 200) {
    const result = await tx.financialCell.createMany({ data: records.slice(offset, offset + 200) });
    created += result.count;
  }
  const staged = await tx.financialCell.findMany({ where });
  verifyImmutableRevision(records, staged.map(financialPayload));
  return { created, reused: 0 };
}

export class FinancialV6Repository {
  persist<T extends { records: FinancialV6Record[] }>(emailId: string, prepare: (tx: Prisma.TransactionClient) => Promise<T>, allowEmpty = false) {
    return prisma.$transaction(async tx => {
      const plan = await prepare(tx);
      const result = await saveImmutableFinancialV6(tx, emailId, plan.records, allowEmpty);
      return { ...plan, ...result };
    }, { timeout: 120_000, isolationLevel: "Serializable" });
  }
}
