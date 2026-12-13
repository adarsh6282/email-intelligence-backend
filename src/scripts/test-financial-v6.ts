import { prisma } from "../config/database";
import { FinancialV6Service } from "../services/financial-v6.service";

async function main() {
  const emailId = process.argv[2];
  if (!emailId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(emailId)) throw new Error("Supply an email UUID");
  const { summary } = await new FinancialV6Service().preview(emailId);
  console.table({ ...("sourceBaseline" in summary ? { "Primary source baseline": summary.sourceBaseline } : { "Financial V5": summary.v5 }),
    "Financial V6 preview": summary.v6 });
  console.table(summary.corrections);
  console.log("Preview completed without database writes.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
