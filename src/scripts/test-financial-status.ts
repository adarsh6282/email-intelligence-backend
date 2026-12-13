import { prisma } from "../config/database";

async function main() {
  const emailId = process.argv[2];

  if (!emailId) {
    throw new Error("Email ID is required");
  }

  const records = await prisma.financialCell.groupBy({
    by: ["revision", "status"],

    where: {
      sourceUnit: {
        batch: {
          document: {
            attachment: {
              emailId,
            },
          },
        },
      },
    },

    _count: {
      _all: true,
    },
  });

  const summary = new Map<
    string,
    {
      total: number;
      candidates: number;
      needsReview: number;
      missing: number;
      nonNumeric: number;
    }
  >();

  for (const record of records) {
    if (!summary.has(record.revision)) {
      summary.set(record.revision, {
        total: 0,
        candidates: 0,
        needsReview: 0,
        missing: 0,
        nonNumeric: 0,
      });
    }

    const data = summary.get(record.revision)!;

    const count = record._count._all;

    data.total += count;

    switch (record.status) {
      case "CANDIDATE":
        data.candidates += count;
        break;

      case "NEEDS_REVIEW":
        data.needsReview += count;
        break;

      case "MISSING":
        data.missing += count;
        break;

      case "NON_NUMERIC":
        data.nonNumeric += count;
        break;
    }
  }

  console.table(
    Object.fromEntries(summary)
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });