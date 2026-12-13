import type { TableReconciliationReport } from "../services/table-reconciliation.service";
import type { RecoveryCell } from "./table-recovery-comparison";

function escape(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);
}

function image(url: string | null, description: string) {
  if (!url) return "<p>Verified image is unavailable.</p>";
  return '<a href="' + escape(url) + '"><img loading="lazy" src="' + escape(url) + '" alt="' +
    escape(description) + '"></a>';
}

function coordinates(cell: RecoveryCell) {
  return "[" + [cell.row, cell.rowEnd, cell.column, cell.columnEnd].join(", ") + "]";
}

function cells(items: RecoveryCell[]) {
  return "<table><thead><tr><th>Grid span [row, end, column, end)</th><th>Extracted text</th><th>Headers</th><th>PDF bounds</th></tr></thead><tbody>" +
    items.map(cell => "<tr><td>" + coordinates(cell) + "</td><td>" + escape(cell.text) + "</td><td>" +
      [cell.rowHeader && "Row", cell.columnHeader && "Column"].filter(Boolean).join(", ") +
      "</td><td>" + escape(cell.box ? JSON.stringify(cell.box) : "Unmapped") + "</td></tr>").join("") + "</tbody></table>";
}

function list(items: string[]) {
  return items.length ? "<ul>" + items.map(item => "<li>" + escape(item) + "</li>").join("") + "</ul>" : "<p>None detected.</p>";
}

export function renderTableReconciliationReport(report: TableReconciliationReport) {
  const sections = report.pages.map(page => "<section><h2>Physical page " + page.pageNumber + "</h2>" +
    "<p>Original image and bounding boxes are available for review. Grid coordinates are zero-based.</p>" +
    (page.unrelatedPrimaryTables.length ? "<p>Other primary tables outside the pilot region: " +
      escape(page.unrelatedPrimaryTables.join(", ")) + ".</p>" : "") +
    image(page.originalImage, "Original page " + page.pageNumber) +
    (page.imageIssue ? "<p>" + escape(page.imageIssue) + "</p>" : "") +
    page.tables.map(table => "<article><h3>" + escape(table.primary.id) + " — " + escape(table.decision) + "</h3><p>" +
      escape(table.reason) + "</p><p>Primary cells with recorded uncertainty: " + table.primaryUncertainty.length + "</p>" +
      "<details><summary>Primary extraction and original cell bounds</summary>" + cells(table.primary.cells) + "</details>" +
      table.evidence.map(evidence => {
        const attempt = page.alternatives.find(alternative => alternative.id === evidence.attemptId);
        const comparison = evidence.comparison?.tables[0];
        return "<details><summary>" + escape(evidence.strategy + " · " + evidence.attemptId) + "</summary><p>" +
          escape(evidence.reason) + "</p>" + image(attempt?.image ?? null, "Input image for " + evidence.strategy) +
          (comparison ? "<p>Reported anomalies: " + comparison.before.anomalyCount + " → " +
            comparison.after.anomalyCount + ". Populated cells: " + comparison.before.filledCells +
            " → " + comparison.after.filledCells + ".</p><h4>Missing numeric tokens and headers</h4>" +
            list([...comparison.lost.numericValues, ...comparison.lost.headers]) +
            "<h4>Added numeric tokens and headers</h4>" + list([...comparison.added.numericValues, ...comparison.added.headers]) : "") +
          "<h4>Changed cells with corresponding image bounds</h4>" +
          list(evidence.changedCells.map(pair => coordinates(pair.primary) + " " + pair.primary.text + " → " +
            coordinates(pair.alternative) + " " + pair.alternative.text + " · PDF " +
            JSON.stringify([pair.primary.box, pair.alternative.box]))) +
          "<h4>Changed financial year associations</h4>" +
          list(evidence.changedYearAssociations.map(pair => pair.primary.text + " at " + coordinates(pair.primary) +
            " · " + pair.before.join(", ") + " → " + pair.after.join(", "))) +
          "<h4>Partial structural findings</h4>" + list(evidence.partial.map(finding => finding.reason)) +
          (evidence.matched ? "<h4>Recovered extraction</h4>" + cells(evidence.matched.cells) :
            (attempt?.tables ?? []).map(unmatched => "<h4>Unassigned recovered table " + escape(unmatched.id) +
              "</h4>" + cells(unmatched.cells)).join("")) + "</details>";
      }).join("") + "</article>").join("") + "</section>").join("");

  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>Table reconciliation review</title><style>" +
    "body{font:16px/1.5 system-ui,sans-serif;max-width:75rem;margin:2rem auto;padding:0 1rem;color:#182235}" +
    "section,article,details{border:1px solid #c9d5e5;padding:1rem;margin:1rem 0;border-radius:.4rem}" +
    "img{max-width:min(100%,46rem);max-height:80vh;object-fit:contain}td,th{text-align:left;padding:.35rem .5rem;" +
    "border-bottom:1px solid #d9e0eb;vertical-align:top;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%}" +
    "summary{cursor:pointer;font-weight:650}details{overflow:auto}</style>" +
    "<h1>Table reconciliation review</h1><p>Original-image review is pending. All recovered content is excluded from verified calculations.</p>" +
    sections + "</html>";
}
