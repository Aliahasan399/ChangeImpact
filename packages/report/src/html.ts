import type { ImpactReport } from "./impact-schema.js";

/**
 * Deterministic HTML rendering of an impact report (ADR-033 §4).
 * Every repository-controlled string is HTML-escaped; the document
 * contains no scripts, styles from data, or external references.
 */

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderImpactHtml(report: ImpactReport): string {
  const scan = report.scan;
  const riskByFinding = new Map<string, { score: number; band: string }>();
  if (report.schemaVersion === "1.1") {
    for (const assessment of report.riskAssessments) {
      riskByFinding.set(assessment.findingId, {
        score: assessment.score,
        band: assessment.band,
      });
    }
  }
  const rows = report.findings
    .map((finding) => {
      const risk = riskByFinding.get(finding.id);
      const riskCell =
        risk === undefined ? "unscored" : `${risk.score} (${escapeHtml(risk.band)})`;
      return `<tr><td>${escapeHtml(finding.targetPath)}</td><td>${escapeHtml(finding.classification)}</td><td>${escapeHtml(finding.certainty)}</td><td>${finding.confidence.toFixed(2)}</td><td>${riskCell}</td></tr>`;
    })
    .join("\n");
  const gaps = report.gaps
    .map(
      (gap) =>
        `<li><strong>${escapeHtml(gap.code)}</strong> (${gap.count})${gap.filePath === undefined ? "" : ` — ${escapeHtml(gap.filePath)}`}: ${escapeHtml(gap.detail)}</li>`,
    )
    .join("\n");
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    "<title>ChangeImpact analysis</title>",
    "</head>",
    "<body>",
    "<h1>ChangeImpact analysis</h1>",
    `<p>Schema ${escapeHtml(report.schemaVersion)} · Comparison ${escapeHtml(scan.comparison)} · Findings ${scan.findingCount} · Evidence ${scan.evidenceCount} · Gaps ${scan.gapCount}${scan.partial ? " · Partial analysis" : ""}</p>`,
    "<h2>Findings</h2>",
    "<table>",
    "<thead><tr><th>Target</th><th>Classification</th><th>Certainty</th><th>Confidence</th><th>Risk</th></tr></thead>",
    "<tbody>",
    rows,
    "</tbody>",
    "</table>",
    "<h2>Gaps</h2>",
    gaps.length > 0 ? `<ul>\n${gaps}\n</ul>` : "<p>No gaps recorded.</p>",
    "<p>Static analysis identifies relationships that may be affected; it does not prove runtime execution. Risk scores come from the deterministic risk model, not from this rendering.</p>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
