import { prisma } from "../config/database";
import { FINANCIAL_BASELINE_REVISION } from "../config/financial";
import { detectTableAnomalies, type TableFinding, type TableFindingSeverity } from "../utils/table-anomaly";
import type { FinancialV6Record } from "../utils/financial-v6-evidence";

interface Coordinates {
  rowStart: number | null;
  rowEnd: number | null;
  columnStart: number | null;
  columnEnd: number | null;
}

interface GridCell {
  id: string;
  rawText: string | null;
  isRowHeader: boolean | null;
  isColumnHeader: boolean | null;
  coordinates: Coordinates;
}

interface CellDiagnostic {
  sourceUnitId: string;
  documentId: string;
  batchId: string;
  tableSourceKey: string | null;
  pageNumbers: number[];
  coordinates: Coordinates;
  rowHeaders: string[];
  columnHeaders: string[];
  reviewReasons: string[];
  measurementType: string | null;
  overlappingCellIds: string[];
  findings: TableFinding[];
}

function intersects(start: number | null, end: number | null, otherStart: number | null, otherEnd: number | null) {
  return start !== null && end !== null && otherStart !== null && otherEnd !== null &&
    start < end && otherStart < otherEnd && start < otherEnd && otherStart < end;
}

function spansMultiple(start: number | null, end: number | null) {
  return start !== null && end !== null && end - start > 1;
}

function gridContext(cell: GridCell, peers: GridCell[]) {
  const { rowStart, rowEnd, columnStart, columnEnd } = cell.coordinates;
  const rowHeaders: string[] = [];
  const columnHeaders: string[] = [];
  const overlappingCellIds: string[] = [];
  const spans = spansMultiple(rowStart, rowEnd) || spansMultiple(columnStart, columnEnd);

  for (const peer of peers) {
    if (peer.id === cell.id) continue;
    const p = peer.coordinates;
    const sameRow = intersects(rowStart, rowEnd, p.rowStart, p.rowEnd);
    const sameColumn = intersects(columnStart, columnEnd, p.columnStart, p.columnEnd);
    if (spans && sameRow && sameColumn) overlappingCellIds.push(peer.id);
    if (!peer.rawText?.trim()) continue;
    if (peer.isRowHeader && sameRow && p.columnEnd !== null && columnStart !== null && p.columnEnd <= columnStart) {
      rowHeaders.push(peer.rawText);
    }
    if (peer.isColumnHeader && sameColumn && p.rowEnd !== null && rowStart !== null && p.rowEnd <= rowStart) {
      columnHeaders.push(peer.rawText);
    }
  }

  return { rowHeaders, columnHeaders, overlappingCellIds };
}

const severityWeight: Record<TableFindingSeverity, number> = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 4 };

function summarize(cells: CellDiagnostic[]) {
  const categoryCounts: Partial<Record<TableFinding["type"], number>> = {};
  const severityCounts = { INFO: 0, LOW: 0, MEDIUM: 0, HIGH: 0 };
  const pages = new Map<string, {
    documentId: string;
    pageNumber: number;
    anomalousCells: number;
    anomalies: number;
    high: number;
    medium: number;
    low: number;
    severityScore: number;
    recoveryFindings: number;
    recoveryScore: number;
    categories: Partial<Record<TableFinding["type"], number>>;
  }>();
  let uniqueAnomalousCells = 0;
  let anomalousCellsWithoutPage = 0;

  for (const cell of cells) {
    for (const finding of cell.findings) {
      categoryCounts[finding.type] = (categoryCounts[finding.type] ?? 0) + 1;
      severityCounts[finding.severity]++;
    }
    const anomalies = cell.findings.filter(finding => finding.severity !== "INFO");
    if (!anomalies.length) continue;
    uniqueAnomalousCells++;
    if (!cell.pageNumbers.length) anomalousCellsWithoutPage++;
    for (const pageNumber of new Set(cell.pageNumbers)) {
      const key = `${cell.documentId}:${pageNumber}`;
      const page = pages.get(key) ?? {
        documentId: cell.documentId, pageNumber, anomalousCells: 0, anomalies: 0,
        high: 0, medium: 0, low: 0, severityScore: 0, recoveryFindings: 0, recoveryScore: 0, categories: {},
      };
      page.anomalousCells++;
      for (const finding of anomalies) {
        page.anomalies++;
        page.severityScore += severityWeight[finding.severity];
        if (finding.severity === "HIGH") page.high++;
        if (finding.severity === "MEDIUM") page.medium++;
        if (finding.severity === "LOW") page.low++;
        if (finding.recommendRecovery && cell.pageNumbers.length === 1) {
          page.recoveryFindings++;
          page.recoveryScore += severityWeight[finding.severity];
        }
        page.categories[finding.type] = (page.categories[finding.type] ?? 0) + 1;
      }
      pages.set(key, page);
    }
  }

  const affectedPages = [...pages.values()].sort((a, b) =>
    b.severityScore - a.severityScore || b.anomalies - a.anomalies ||
    b.high - a.high || a.documentId.localeCompare(b.documentId) || a.pageNumber - b.pageNumber,
  );
  const recoveryPages = affectedPages.filter(page => page.recoveryFindings > 0)
    .sort((a, b) => b.recoveryScore - a.recoveryScore || b.high - a.high);
  return { categoryCounts, severityCounts, uniqueAnomalousCells, anomalousCellsWithoutPage, affectedPages, recoveryPages };
}

export class TableAnomalyService {
  async inspect(emailId: string, db: Pick<typeof prisma, "sourceUnit"> = prisma, financialRevision: string = FINANCIAL_BASELINE_REVISION,
    primaryBaseline?: ReadonlyMap<string, FinancialV6Record>) {
    const units = await db.sourceUnit.findMany({
      where: { type: "TABLE_CELL", batch: { document: { attachment: { emailId } } } },
      select: {
        id: true, batchId: true, parentSourceKey: true, rawText: true, pageNumbers: true,
        rowStart: true, rowEnd: true, columnStart: true, columnEnd: true,
        isRowHeader: true, isColumnHeader: true, reviewReasons: true,
        batch: { select: { documentId: true } },
        financialCells: {
          where: { revision: financialRevision },
          select: { rowHeaders: true, columnHeaders: true, reviewReasons: true, measurementType: true },
        },
      },
      orderBy: [{ batchId: "asc" }, { parentSourceKey: "asc" }, { rowStart: "asc" }, { columnStart: "asc" }, { id: "asc" }],
    });

    // Batch and physical page disambiguate source keys reused in separate Docling outputs.
    const tables = new Map<string, GridCell[]>();
    const cells = units.map(({ rowStart, rowEnd, columnStart, columnEnd, ...unit }) => {
      const cell = { ...unit, coordinates: { rowStart, rowEnd, columnStart, columnEnd } };
      const key = unit.parentSourceKey && unit.pageNumbers.length === 1
        ? JSON.stringify([unit.batchId, unit.parentSourceKey, unit.pageNumbers[0]]) : null;
      if (key) {
        const peers = tables.get(key) ?? [];
        peers.push(cell);
        tables.set(key, peers);
      }
      return { cell, key };
    });

    const diagnostics: CellDiagnostic[] = [];
    for (const { cell, key } of cells) {
      const financial = primaryBaseline ? primaryBaseline.get(cell.id) : cell.financialCells[0];
      const grid = gridContext(cell, key ? tables.get(key)! : []);
      const rowHeaders = [...new Set([...(financial?.rowHeaders ?? []), ...grid.rowHeaders])];
      const columnHeaders = [...new Set([...(financial?.columnHeaders ?? []), ...grid.columnHeaders])];
      const measurementType = financial?.measurementType ?? null;
      const findings = detectTableAnomalies(cell.rawText ?? "", {
        rowHeaders, columnHeaders, measurementType,
        isHeader: cell.isRowHeader === true || cell.isColumnHeader === true,
        overlappingCellIds: grid.overlappingCellIds,
      });
      if (!findings.length) continue;
      diagnostics.push({
        sourceUnitId: cell.id, documentId: cell.batch.documentId, batchId: cell.batchId,
        tableSourceKey: cell.parentSourceKey, pageNumbers: cell.pageNumbers, coordinates: cell.coordinates,
        rowHeaders, columnHeaders, measurementType, findings, overlappingCellIds: grid.overlappingCellIds,
        reviewReasons: [...new Set([...cell.reviewReasons, ...(financial?.reviewReasons ?? [])])],
      });
    }

    return { totalTableCells: units.length, cells: diagnostics, ...summarize(diagnostics) };
  }
}
