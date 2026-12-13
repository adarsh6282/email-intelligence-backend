import { prisma } from "../config/database";

async function main() {
  const emailId = process.argv[2];
  const pageNumber = Number(process.argv[3]);

  if (
    !emailId ||
    !Number.isInteger(pageNumber) ||
    pageNumber < 1
  ) {
    throw new Error("Email ID and page number required");
  }

  const units = await prisma.sourceUnit.findMany({
    where: {
      pageNumbers: {
        has: pageNumber,
      },
      batch: {
        document: {
          attachment: { emailId },
        },
      },
    },
    orderBy: [
      { readingOrder: "asc" },
      { rowStart: "asc" },
      { columnStart: "asc" },
    ],
  });

  console.log("\nPage:", pageNumber);

  console.log("\nPage text:");

  console.table(
    units
      .filter(unit => unit.type === "TEXT")
      .map(unit => ({
        label: unit.label,
        order: unit.readingOrder,
        text: unit.rawText,
      }))
  );

  const tables = units.filter(
    unit => unit.type === "TABLE"
  );

  for (const table of tables) {
    console.log("\nTable:", table.sourceKey);
    console.log("Label:", table.label);

    const cells = units.filter(
      unit =>
        unit.type === "TABLE_CELL" &&
        unit.batchId === table.batchId &&
        unit.parentSourceKey === table.sourceKey
    );

    console.table(
      cells.map(cell => ({
        row: cell.rowStart,
        rowEnd: cell.rowEnd,
        col: cell.columnStart,
        colEnd: cell.columnEnd,
        text: cell.rawText,
        rowHeader: cell.isRowHeader,
        colHeader: cell.isColumnHeader,
      }))
    );
  }
}

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });