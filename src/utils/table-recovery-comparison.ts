import type { DoclingDocument } from "../types/docling.types";
import type { ProcessedImage } from "../types/image-preprocessing.types";
import { mapToPdfCoordinates } from "./image-coordinates";
import { detectTableAnomalies } from "./table-anomaly";
import { extractTableUnit } from "./financial-context-v6";

export interface Box { left: number; top: number; right: number; bottom: number }
type ImageGeometry = Pick<ProcessedImage, "crop" | "rotation" | "viewportTransform" | "width" | "height">;
export interface RecoveryCell {
  text: string;
  row: number;
  rowEnd: number;
  column: number;
  columnEnd: number;
  rowHeader: boolean;
  columnHeader: boolean;
  box: Box | null;
}
export interface RecoveryTable {
  id: string;
  box: Box | null;
  rows: number;
  columns: number;
  cells: RecoveryCell[];
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function doclingImageBox(raw: unknown, pageSize: unknown, image: Pick<ImageGeometry, "width" | "height">): Box | null {
  const { l, t, r, b, coord_origin } = object(raw);
  const { width, height } = object(pageSize);
  if (typeof l !== "number" || typeof t !== "number" || typeof r !== "number" || typeof b !== "number" ||
      typeof width !== "number" || typeof height !== "number" ||
      ![l, t, r, b, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      (coord_origin !== "TOPLEFT" && coord_origin !== "BOTTOMLEFT")) return null;
  if (Math.abs((width / height) / (image.width / image.height) - 1) > 0.02) return null;
  const top = coord_origin === "TOPLEFT" ? t : height - t;
  const bottom = coord_origin === "TOPLEFT" ? b : height - b;
  const tolerance = 1; // Rounding at the page boundary in Docling PDF points.
  if (l >= r || top >= bottom || l < -tolerance || top < -tolerance ||
      r > width + tolerance || bottom > height + tolerance) return null;
  return { left: Math.max(0, l) * image.width / width, top: Math.max(0, top) * image.height / height,
    right: Math.min(width, r) * image.width / width, bottom: Math.min(height, bottom) * image.height / height };
}

export function doclingPdfBox(raw: unknown, pageSize: unknown, image: ImageGeometry): Box | null {
  const box = doclingImageBox(raw, pageSize, image);
  if (!box) return null;
  try {
    const points = [
      mapToPdfCoordinates(box.left, box.top, image), mapToPdfCoordinates(box.right, box.top, image),
      mapToPdfCoordinates(box.left, box.bottom, image), mapToPdfCoordinates(box.right, box.bottom, image),
    ];
    const xs = points.map(p => p.x);
    const ys = points.map(p => p.y);
    if (![...xs, ...ys].every(Number.isFinite)) return null;
    // In PDF space the second axis increases upwards. Box fields store coordinate minima/maxima.
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  } catch {
    return null;
  }
}

export function tablesForPage(document: DoclingDocument, page: number, image: ImageGeometry): RecoveryTable[] {
  const size = object(document.pages[String(page)]).size;
  const singleDocumentPage = Object.keys(document.pages).length === 1 && String(page) in document.pages;
  return document.tables.filter(table => singleDocumentPage || table.prov.some(provenance => provenance.page_no === page)).map(table => {
    const locations = table.prov.filter(provenance => provenance.page_no === page);
    // Docling's table cells do not carry a page number of their own.
    const singlePage = table.prov.every(provenance => provenance.page_no === page);
    const box = locations.length === 1 && singlePage ? doclingPdfBox(locations[0]?.bbox, size, image) : null;
    return {
      id: table.self_ref, box, rows: table.data.num_rows, columns: table.data.num_cols,
      cells: table.data.table_cells.map(raw => {
        const cell = object(raw);
        const index = (key: string) => Number.isSafeInteger(cell[key]) ? cell[key] as number : -1;
        return {
          text: typeof cell.text === "string" ? cell.text : "",
          row: index("start_row_offset_idx"), rowEnd: index("end_row_offset_idx"),
          column: index("start_col_offset_idx"), columnEnd: index("end_col_offset_idx"),
          rowHeader: cell.row_header === true, columnHeader: cell.column_header === true,
          box: box ? doclingPdfBox(cell.bbox, size, image) : null,
        };
      }),
    };
  });
}

export function overlap(a: Box, b: Box) {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

function area(box: Box) { return (box.right - box.left) * (box.bottom - box.top); }

export function matchTables(primary: RecoveryTable[], recovered: RecoveryTable[]) {
  const candidates = (table: RecoveryTable, options: RecoveryTable[]) => options.filter(other => {
    if (!table.box || !other.box) return false;
    const shared = overlap(table.box, other.box);
    return shared / (area(table.box) + area(other.box) - shared) >= 0.4;
  });
  return primary.flatMap(table => {
    const matches = candidates(table, recovered);
    return matches.length === 1 && candidates(matches[0]!, primary).length === 1
      ? [{ primary: table, recovered: matches[0]! }] : [];
  });
}

const normalize = (text: string) => text.trim().replace(/[–—−]/g, "-").replace(/\s+/g, " ");
const numericTokens = (text: string) => normalize(text).match(/(?:[£$€]\s*)?[+-]?\d[\d,]*(?:\.\d+)?\s*%?/g)?.map(value => value.trim()) ?? [];
const wordTokens = (text: string) => normalize(text).toLowerCase().match(/\p{L}+/gu) ?? [];
const financialYears = (text: string) => normalize(text).match(/\b(?:19|20)\d{2}(?:[-/]\d{2,4})?\b/g) ?? [];

function missing(before: string[], after: string[]) {
  const available = new Map<string, number>();
  for (const value of after) available.set(value, (available.get(value) ?? 0) + 1);
  return before.filter(value => {
    const remaining = available.get(value) ?? 0;
    if (remaining) available.set(value, remaining - 1);
    return !remaining;
  });
}

function inspect(table: RecoveryTable) {
  const occupied = new Set<string>();
  let overlaps = 0;
  let invalidCells = 0;
  const findings = table.cells.flatMap(cell => {
    const rows = cell.row >= 0 && cell.rowEnd > cell.row && cell.rowEnd <= table.rows;
    const columns = cell.column >= 0 && cell.columnEnd > cell.column && cell.columnEnd <= table.columns;
    if (rows && columns && table.rows * table.columns <= 100_000) {
      for (let row = cell.row; row < cell.rowEnd; row++) {
        for (let column = cell.column; column < cell.columnEnd; column++) {
          const key = row + ":" + column;
          if (occupied.has(key)) overlaps++;
          occupied.add(key);
        }
      }
    } else invalidCells++;
    const columnHeaders = table.cells.filter(header =>
      header.columnHeader && header.rowEnd <= cell.row &&
      header.column < cell.columnEnd && cell.column < header.columnEnd).map(header => header.text);
    return detectTableAnomalies(cell.text, { columnHeaders, isHeader: cell.columnHeader || cell.rowHeader })
      .map(finding => ({ ...finding, row: cell.row, column: cell.column }));
  });

  const filled = table.cells.filter(cell => cell.text.trim());
  const headers = filled.filter(cell => cell.columnHeader || cell.rowHeader);
  const protectedValues = filled.flatMap(cell => {
    const text = normalize(cell.text);
    const declaration = extractTableUnit(cell.text);
    const validComplex = findings.some(finding => finding.rawValue === cell.text && finding.severity === "INFO");
    const negative = /^(?:\(\s*[£$€]?\s*\d|[-]\s*[£$€]?\s*\d)/.test(text);
    return declaration || validComplex || negative ? [text] : [];
  });
  const association = (cell: RecoveryCell) => {
    const contextual = headers.filter(header =>
      (header.columnHeader && header.rowEnd <= cell.row &&
        header.column < cell.columnEnd && cell.column < header.columnEnd) ||
      (header.rowHeader && header.columnEnd <= cell.column &&
        header.row < cell.rowEnd && cell.row < header.rowEnd),
    ).map(header => normalize(header.text)).sort();
    return JSON.stringify([normalize(cell.text), contextual]);
  };
  return {
    rows: table.rows, columns: table.columns, cells: table.cells.length, filledCells: filled.length,
    missingGridSlots: invalidCells ? null : table.rows * table.columns - occupied.size, overlaps, invalidCells,
    findings: findings.filter(finding => finding.severity !== "INFO"),
    values: filled.flatMap(cell => numericTokens(cell.text)),
    words: filled.flatMap(cell => wordTokens(cell.text)),
    headers: headers.map(cell => normalize(cell.text)),
    years: filled.flatMap(cell => financialYears(cell.text)),
    units: filled.flatMap(cell => extractTableUnit(cell.text) ? [normalize(cell.text)] :
      cell.text.match(/[£$€%]|\b(?:GBP|USD|EUR|millions?|thousands?|billions?)\b/gi) ?? []),
    protectedValues,
    associations: filled.filter(cell => !cell.rowHeader && !cell.columnHeader && numericTokens(cell.text).length).map(association),
    layout: filled.map(cell => JSON.stringify([cell.row, cell.rowEnd, cell.column, cell.columnEnd, normalize(cell.text), cell.rowHeader, cell.columnHeader])),
  };
}

export function compareTableRecovery(primary: RecoveryTable[], recovered: RecoveryTable[]) {
  const pairs = matchTables(primary, recovered);
  const inspections = new Map([...primary, ...recovered].map(table => [table, inspect(table)]));
  const tables = pairs.map(({ primary, recovered }) => {
    const before = inspections.get(primary)!;
    const after = inspections.get(recovered)!;
    const anomalyIdentity = (finding: typeof before.findings[number]) => JSON.stringify([finding.type, normalize(finding.rawValue)]);
    const newKeys = missing(after.findings.map(anomalyIdentity), before.findings.map(anomalyIdentity));
    const newAnomalies = after.findings.filter(finding => {
      const index = newKeys.indexOf(anomalyIdentity(finding));
      return index >= 0 && newKeys.splice(index, 1).length > 0;
    });
    const lost = {
      numericValues: missing(before.values, after.values), textTokens: missing(before.words, after.words),
      headers: missing(before.headers, after.headers), financialYears: missing(before.years, after.years),
      units: missing(before.units, after.units), validFormats: missing(before.protectedValues, after.protectedValues),
    };
    const added = {
      numericValues: missing(after.values, before.values), headers: missing(after.headers, before.headers),
      financialYears: missing(after.years, before.years), units: missing(after.units, before.units),
    };
    const unchangedValueCells = new Set(recovered.cells.map(cell => normalize(cell.text)));
    const compareRows = recovered.cells.filter(cell => cell.text.trim() &&
      !primary.cells.some(original => normalize(original.text) === normalize(cell.text) && original.row === cell.row && original.column === cell.column));
    const associationChanges = missing(before.associations, after.associations).length;
    const geometryRegression = after.overlaps > before.overlaps || after.invalidCells > before.invalidCells ||
      (before.missingGridSlots !== null && after.missingGridSlots !== null && after.missingGridSlots > before.missingGridSlots);
    const lostEvidence = Object.values(lost).some(values => values.length > 0) || after.filledCells < before.filledCells;
    return {
      primaryTable: primary.id, recoveredTable: recovered.id, primaryBox: primary.box, recoveredBox: recovered.box,
      before: { rows: before.rows, columns: before.columns, cells: before.cells, filledCells: before.filledCells,
        missingGridSlots: before.missingGridSlots, overlaps: before.overlaps, invalidCells: before.invalidCells,
        anomalyCount: before.findings.length, anomalies: before.findings, headers: before.headers },
      after: { rows: after.rows, columns: after.columns, cells: after.cells, filledCells: after.filledCells,
        missingGridSlots: after.missingGridSlots, overlaps: after.overlaps, invalidCells: after.invalidCells,
        anomalyCount: after.findings.length, anomalies: after.findings, headers: after.headers },
      lost, added, associationChanges, newAnomalies, recoveredValues: compareRows,
      disappearedCells: primary.cells.filter(cell => cell.text.trim() && !unchangedValueCells.has(normalize(cell.text))),
      geometryRegression, lostEvidence, unchanged: JSON.stringify(before.layout) === JSON.stringify(after.layout),
      fewerAnomalies: after.findings.length < before.findings.length || after.overlaps < before.overlaps,
    };
  });
  const unmatchedPrimary = primary.filter(table => !pairs.some(pair => pair.primary === table)).map(table => table.id);
  const unmatchedRecovered = recovered.filter(table => !pairs.some(pair => pair.recovered === table)).map(table => table.id);
  let decision: "IMPROVEMENT_CANDIDATE" | "NO_IMPROVEMENT" | "REGRESSION" | "AMBIGUOUS";
  let reason: string;
  if (!pairs.length || unmatchedPrimary.length || unmatchedRecovered.length) {
    decision = "AMBIGUOUS";
    reason = "Table regions did not match one-to-one. Inspect the original image for missing or split tables.";
  } else if (tables.some(table => table.lostEvidence || table.geometryRegression || table.newAnomalies.length)) {
    decision = "REGRESSION";
    reason = "At least one matched region may have lost source content, worsened geometry, or introduced new anomalies.";
  } else if (tables.some(table => table.associationChanges || Object.values(table.added).some(values => values.length))) {
    decision = "AMBIGUOUS";
    reason = "Financial evidence or header associations were added or changed. Verify them against the original image.";
  } else if (tables.some(table => table.fewerAnomalies)) {
    decision = "IMPROVEMENT_CANDIDATE";
    reason = "Known issues decreased and the content and geometry checks found no losses. Verify against the original image.";
  } else if (tables.every(table => table.unchanged)) {
    decision = "NO_IMPROVEMENT";
    reason = "The table layouts and text agree, which does not establish accuracy.";
  } else {
    decision = "AMBIGUOUS";
    reason = "Content or layout changed without clear improvement.";
  }
  const summarize = (scope: RecoveryTable[]) => scope.map(table => {
    const inspection = inspections.get(table)!;
    return { id: table.id, rows: table.rows, columns: table.columns, cells: table.cells.length,
      anomalyCount: inspection.findings.length, overlaps: inspection.overlaps, geometryMapped: table.box !== null };
  });
  return { decision, reason, requiresOriginalImageReview: true, primaryTables: primary.length,
    recoveredTables: recovered.length, primarySummary: summarize(primary), recoveredSummary: summarize(recovered),
    unmatchedPrimary, unmatchedRecovered, tables };
}
