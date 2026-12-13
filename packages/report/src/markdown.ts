/**
 * Deterministic Markdown renderer (ADR-031, P4-4) over the composed
 * `{changeReport, impactReport@1.1}` pair. All repository-controlled
 * strings pass through `escapeMarkdown` (control characters replaced,
 * Markdown-active punctuation escaped) so filenames/specifiers can never
 * inject headings, links, HTML, or code fences. No timestamps, host
 * paths, or source content are emitted.
 */
import { ChangeImpactError } from "@changeimpact/core";
import type { ChangeReport } from "./change-schema.js";
import type { ImpactReportV11 } from "./impact-schema.js";

export interface MarkdownReportInput {
  readonly changeReport: ChangeReport;
  readonly impactReport: ImpactReportV11;
}

const MAX_SYMBOL_CHANGES = 100;
const MAX_RECOMMENDATIONS = 500;
const MAX_EVIDENCE_ROWS = 500;
const MAX_COVERAGE_FILES = 200;

export function escapeMarkdown(value: string): string {
  return value
    .replace(/[\n\r\t]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "\ufffd")
    .replace(/\\/gu, "\\\\")
    .replace(/&/gu, "\\&")
    .replace(/([`*_[\]()#|<>~])/gu, "\\$1");

}

function truncNote(shown: number, total: number): string {
  return total > shown ? `\n\n_(${total - shown} more omitted)_` : "";
}

export function renderMarkdownReport(input: MarkdownReportInput): string {
  const { changeReport, impactReport } = input;
  if (changeReport.scan.analysisId !== impactReport.scan.analysisId) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Change and impact reports belong to different analyses.",
    );
  }
  const lines: string[] = [];

  lines.push("# ChangeImpact analysis", "");
  lines.push(
    "Static analysis only: affected components *may* be affected — nothing here proves runtime execution. " +
      "Risk scores are provisional (`risk-model/0.1`): relative explainability aids, not failure probabilities, security severities, or cross-repository benchmarks.",
    "",
  );

  const scan = impactReport.scan;
  const bandCounts = new Map<string, number>();
  for (const a of impactReport.riskAssessments) {
    bandCounts.set(a.band, (bandCounts.get(a.band) ?? 0) + 1);
  }
  lines.push("## Summary", "");
  lines.push(
    `- Base: \`${escapeMarkdown(scan.baseOid ?? "(none)")}\`  Head: \`${escapeMarkdown(scan.headOid ?? "(none)")}\`  Comparison: ${escapeMarkdown(scan.comparison)}`,
    `- Git: ${escapeMarkdown(scan.gitVersion)}`,
    `- Files changed: ${changeReport.scan.fileChangeCount}  Symbol changes: ${changeReport.scan.symbolChangeCount}  Hunks: ${changeReport.scan.hunkCount}`,
    `- Findings: ${scan.findingCount}  Evidence: ${scan.evidenceCount}  Seeds: ${scan.seedCount}  Visited nodes: ${scan.visitedNodes}`,
    `- Risk assessments: ${scan.riskAssessmentCount} (bands: ${[...bandCounts.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([band, count]) => `${band}=${count}`)
      .join(", ") || "none"}; model ${escapeMarkdown(scan.riskModelVersion)}, mode ${escapeMarkdown(scan.riskModelMode)})`,
    `- Coverage: ${escapeMarkdown(scan.coverageStatus)}  Recommended tests: ${scan.recommendationCount}  Test gaps: ${scan.testGapCount}`,
    `- Gaps: ${scan.gapCount}${scan.partial ? "  (partial: traversal truncated)" : ""}`,
    "",
  );

  lines.push("## Changes", "");
  if (changeReport.files.length === 0) {
    lines.push("_No file changes._", "");
  } else {
    for (const file of changeReport.files) {
      const target = (file.newPath ?? file.oldPath)?.display ?? file.id;
      const rename =
        file.oldPath !== undefined &&
        file.newPath !== undefined &&
        file.oldPath.display !== file.newPath.display
          ? `${file.oldPath.display} -> ${file.newPath.display}`
          : target;
      lines.push(
        `- ${escapeMarkdown(file.kind)} ${escapeMarkdown(rename)}${file.binary ? " [binary]" : ""} (${file.hunks.length} hunks)`,
      );
    }
    lines.push("");
  }

  lines.push("## Changed symbols", "");
  const shownSymbols = changeReport.symbolChanges.slice(0, MAX_SYMBOL_CHANGES);
  if (shownSymbols.length === 0) {
    lines.push("_None._", "");
  } else {
    for (const change of shownSymbols) {
      lines.push(
        `- ${escapeMarkdown(change.kind)} ${escapeMarkdown(change.targetPath.display)} (${escapeMarkdown(change.certainty)}: ${escapeMarkdown(change.confidenceBasis)})`,
      );
    }
    lines.push(truncNote(shownSymbols.length, changeReport.symbolChanges.length), "");
  }

  lines.push("## Impact findings", "");
  if (impactReport.findings.length === 0) {
    lines.push("_No affected dependents._", "");
  } else {
    for (const finding of impactReport.findings) {
      lines.push(
        `- ${escapeMarkdown(finding.classification)} ${escapeMarkdown(finding.targetType)} ${escapeMarkdown(finding.targetPath)} (depth ${finding.depth}, ${escapeMarkdown(finding.certainty)} ${finding.confidence.toFixed(2)}) via ${finding.evidencePath.map(escapeMarkdown).join(" → ")}`,
      );
    }
    lines.push("");
  }

  lines.push("## Risk by finding", "");
  const assessmentByFinding = new Map(
    impactReport.riskAssessments.map((a) => [a.findingId, a] as const),
  );
  if (impactReport.riskAssessments.length === 0) {
    lines.push("_No risk assessments (no eligible findings)._", "");
  } else {
    for (const finding of impactReport.findings) {
      const assessment = assessmentByFinding.get(finding.id);
      if (assessment === undefined) continue;
      lines.push(
        `### ${escapeMarkdown(finding.targetType)} ${escapeMarkdown(finding.targetPath)} — ${escapeMarkdown(assessment.band)} ${assessment.score} (${escapeMarkdown(assessment.modelVersion)}, ${escapeMarkdown(assessment.mode)})`,
        "",
        "| Factor | Raw | Normalized | Weight | Contribution | Evidence |",
        "| --- | ---: | ---: | ---: | ---: | --- |",
      );
      for (const factor of assessment.factors) {
        lines.push(
          `| ${escapeMarkdown(factor.id)} | ${factor.rawValue.toFixed(4)} | ${factor.normalized.toFixed(4)} | ${factor.weight.toFixed(4)} | ${factor.contribution.toFixed(4)} | ${factor.evidenceIds.map(escapeMarkdown).join(", ")} |`,
        );
      }
      lines.push("");
    }
  }

  lines.push("## Recommended tests", "");
  lines.push(`Test inventory: ${impactReport.testInventory.length} candidate test file(s).`, "");
  for (const t of impactReport.testInventory.slice(0, MAX_COVERAGE_FILES)) {
    lines.push(
      `- ${escapeMarkdown(t.path)} — framework ${escapeMarkdown(t.framework)} (${t.detectionReasons.map(escapeMarkdown).join(", ")})`,
    );
  }
  if (impactReport.testInventory.length > 0) {
    lines.push(truncNote(Math.min(impactReport.testInventory.length, MAX_COVERAGE_FILES), impactReport.testInventory.length), "");
  }
  const shownRecs = impactReport.recommendations.slice(0, MAX_RECOMMENDATIONS);
  if (shownRecs.length === 0) {
    lines.push("_No test recommendations._", "");
  } else {
    for (const rec of shownRecs) {
      lines.push(
        `- ${escapeMarkdown(rec.testPath)} for ${escapeMarkdown(rec.targetPath)} — tier ${rec.tier} ${escapeMarkdown(rec.basis)} (${escapeMarkdown(rec.certainty)} ${rec.confidence.toFixed(2)}${rec.cochangeCount !== undefined ? `, co-changed ${rec.cochangeCount}x` : ""})`,
      );
    }
    lines.push(truncNote(shownRecs.length, impactReport.recommendations.length), "");
  }

  lines.push("## Test gaps", "");
  if (impactReport.testGaps.length === 0) {
    lines.push("_No test gaps._", "");
  } else {
    for (const gap of impactReport.testGaps) {
      lines.push(
        `- ${escapeMarkdown(gap.targetType)} ${escapeMarkdown(gap.targetPath)} — ${escapeMarkdown(gap.reason)} (coverage: ${escapeMarkdown(gap.coverageState)})`,
      );
    }
    lines.push("");
  }

  lines.push("## Coverage observations", "");
  const coverage = impactReport.coverage;
  lines.push(
    `- Status: ${escapeMarkdown(coverage.status)}${coverage.format !== undefined ? `  Format: ${escapeMarkdown(coverage.format)}` : ""}${coverage.artifactDigest !== undefined ? `  Artifact digest: ${escapeMarkdown(coverage.artifactDigest)}` : ""}`,
    "- Provenance: runtime-observed (supplied artifact; aggregate counters never name an individual test).",
  );
  const shownCovFiles = coverage.files.slice(0, MAX_COVERAGE_FILES);
  for (const f of shownCovFiles) {
    lines.push(
      `- ${escapeMarkdown(f.path)}: fraction ${f.fraction === null ? "n/a" : f.fraction.toFixed(4)}${f.stale ? " (stale)" : ""}`,
    );
  }
  if (shownCovFiles.length > 0) lines.push(truncNote(shownCovFiles.length, coverage.files.length));
  lines.push("");

  lines.push("## Gaps and limitations", "");
  const allGaps = impactReport.gaps;
  if (allGaps.length === 0) {
    lines.push("_No gaps recorded._");
  } else {
    for (const gap of allGaps) {
      lines.push(
        `- ${escapeMarkdown(gap.code)} (${gap.count})${gap.filePath !== undefined ? ` ${escapeMarkdown(gap.filePath)}` : ""}: ${escapeMarkdown(gap.detail)}`,
      );
    }
  }
  lines.push(
    "",
    "- Static analysis does not prove runtime execution or that a recommended test exercises the affected behavior.",
    "- Aggregate coverage cannot attribute hits to individual tests; missing coverage input is not zero coverage.",
    "- Risk is provisional (`risk-model/0.1`) and not comparable across repositories without calibration.",
    "",
  );

  lines.push("## Evidence appendix", "");
  const shownEvidence = impactReport.evidence.slice(0, MAX_EVIDENCE_ROWS);
  if (shownEvidence.length === 0) {
    lines.push("_No evidence rows._", "");
  } else {
    for (const item of shownEvidence) {
      lines.push(
        `- ${escapeMarkdown(item.id)} — ${escapeMarkdown(item.kind)} ${escapeMarkdown(item.filePath)} via ${escapeMarkdown(item.edgeId)} (${escapeMarkdown(item.certainty)} ${item.confidence.toFixed(2)})${item.spanStart !== undefined ? ` [${item.spanStart},${item.spanEnd ?? item.spanStart})` : ""}${item.specifier !== undefined ? ` specifier ${escapeMarkdown(item.specifier)}` : ""}`,
      );
    }
    lines.push(truncNote(shownEvidence.length, impactReport.evidence.length), "");
  }

  // Severity factor evidence references change-report ids (symbol/file
  // changes), resolved here from the composed change report.
  const severityRefs = new Set<string>();
  for (const a of impactReport.riskAssessments) {
    for (const f of a.factors) {
      if (f.id === "changeSeverity") {
        for (const id of f.evidenceIds) severityRefs.add(id);
      }
    }
  }
  if (severityRefs.size > 0) {
    lines.push("Referenced change evidence (severity factors):", "");
    const symbolChangeById = new Map(changeReport.symbolChanges.map((s) => [s.id, s] as const));
    const fileChangeById = new Map(changeReport.files.map((f) => [f.id, f] as const));
    for (const id of [...severityRefs].sort()) {
      const sym = symbolChangeById.get(id);
      if (sym !== undefined) {
        lines.push(
          `- ${escapeMarkdown(id)} — symbol change ${escapeMarkdown(sym.kind)} ${escapeMarkdown(sym.targetPath.display)} (${escapeMarkdown(sym.confidenceBasis)})`,
        );
        continue;
      }
      const file = fileChangeById.get(id);
      if (file !== undefined) {
        lines.push(
          `- ${escapeMarkdown(id)} — file change ${escapeMarkdown(file.kind)} ${escapeMarkdown((file.newPath ?? file.oldPath)?.display ?? "")}`,
        );
        continue;
      }
      lines.push(`- ${escapeMarkdown(id)} — (unresolved change evidence)`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}
