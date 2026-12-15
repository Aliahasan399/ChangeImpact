import type {
  ChangeReport,
  GraphSummary,
  ImpactReport,
  ImpactReportV11,
} from "@changeimpact/report";

/** Strip terminal control/escape sequences from repository-controlled text. */
export function sanitizeTerminal(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "\ufffd");
}

export interface ChangedOnlyProjection {
  /**
   * Filtered copy for Markdown rendering: findings-derived arrays and
   * their scan counts are projected; scan-wide sections (gaps, coverage,
   * test inventory) intentionally remain full-analysis context.
   */
  report: ImpactReportV11;
  findings: ImpactReportV11["findings"];
  totalFindings: number;
}

/**
 * ADR-034 R-B changed-only projection: filters presentation to findings
 * whose target file changed. The full analysis (and JSON output) always
 * retains every finding — transitive context is never dropped.
 */
export function projectChangedOnly(
  report: ImpactReportV11,
  changeReport: ChangeReport,
): ChangedOnlyProjection {
  const changedPaths = new Set<string>();
  for (const file of changeReport.files) {
    const display = file.newPath?.display ?? file.oldPath?.display;
    if (display !== undefined) changedPaths.add(display);
  }
  const findings = report.findings.filter((f) => changedPaths.has(f.targetPath));
  const ids = new Set(findings.map((f) => f.id));
  const riskAssessments = report.riskAssessments.filter((a) => ids.has(a.findingId));
  const recommendations = report.recommendations.filter((r) => ids.has(r.findingId));
  const testGaps = report.testGaps.filter((g) => ids.has(g.findingId));
  const referencedEvidence = new Set<string>();
  for (const finding of findings) {
    for (const ref of finding.evidenceRefs) referencedEvidence.add(ref);
  }
  for (const assessment of riskAssessments) {
    for (const factor of assessment.factors) {
      for (const ref of factor.evidenceIds) referencedEvidence.add(ref);
    }
  }
  const evidence = report.evidence.filter((row) => referencedEvidence.has(row.id));
  const riskModelMode =
    riskAssessments.length === 0
      ? ("none" as const)
      : riskAssessments.every((a) => a.mode === "full")
        ? ("full" as const)
        : ("reduced" as const);
  return {
    findings,
    totalFindings: report.findings.length,
    report: {
      ...report,
      findings,
      evidence,
      riskAssessments,
      recommendations,
      testGaps,
      scan: {
        ...report.scan,
        findingCount: findings.length,
        evidenceCount: evidence.length,
        recommendationCount: recommendations.length,
        testGapCount: testGaps.length,
        riskAssessmentCount: riskAssessments.length,
        riskModelMode,
      },
    },
  };
}

export function formatImpactSummary(
  report: ImpactReport,
  outputPath?: string,
  projection?: ChangedOnlyProjection,
): string {
  const { scan } = report;
  const shownFindings = projection?.findings ?? report.findings;
  const byClassification = new Map<string, number>();
  for (const finding of shownFindings) {
    byClassification.set(
      finding.classification,
      (byClassification.get(finding.classification) ?? 0) + 1,
    );
  }
  const lines = [
    "ChangeImpact — impact analysis",
    `Base: ${scan.baseOid ?? "(none)"}  Head: ${scan.headOid ?? "(none)"}  Comparison: ${scan.comparison}`,
    `Findings: ${projection !== undefined ? `${shownFindings.length} of ${scan.findingCount} shown` : scan.findingCount} (${[...byClassification.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, count]) => `${name}=${count}`)
      .join(" ")})`,
    `Evidence: ${scan.evidenceCount}  Seeds: ${scan.seedCount}  Visited: ${scan.visitedNodes}`,
    `Gaps: ${scan.gapCount}${scan.partial ? "  (partial: traversal truncated)" : ""}`,
  ];

  if (report.schemaVersion === "1.1") {
    const bandCounts = new Map<string, number>();
    for (const a of report.riskAssessments) {
      bandCounts.set(a.band, (bandCounts.get(a.band) ?? 0) + 1);
    }
    lines.push(
      `Risk: ${report.scan.riskAssessmentCount} assessment(s) (${[...bandCounts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([band, count]) => `${band}=${count}`)
        .join(" ") || "none"}; ${report.scan.riskModelVersion} ${report.scan.riskModelMode})`,
      `Coverage: ${report.scan.coverageStatus}  Recommended tests: ${report.scan.recommendationCount}  Test gaps: ${report.scan.testGapCount}`,
    );
  }

  if (projection !== undefined) {
    lines.push(
      `Changed-only: showing ${projection.findings.length} of ${projection.totalFindings} findings (full analysis retained in JSON output).`,
    );
  }
  for (const finding of shownFindings.slice(0, 20)) {
    lines.push(
      `  ${finding.classification} ${finding.targetType} ${sanitizeTerminal(finding.targetPath)} (depth ${finding.depth}, ${finding.certainty} ${finding.confidence.toFixed(2)})`,
    );
  }
  if (shownFindings.length > 20) {
    lines.push(`  … and ${shownFindings.length - 20} more`);
  }

  if (report.gaps.length > 0) {
    lines.push("Top gaps:");
    for (const gap of report.gaps.slice(0, 5)) {
      const location = gap.filePath === undefined ? "" : ` ${sanitizeTerminal(gap.filePath)}`;
      lines.push(`  ${sanitizeTerminal(gap.code)} (${gap.count})${location}`);
    }
  }

  if (outputPath !== undefined) {
    lines.push(`Output: ${outputPath}`);
  }

  return lines.join("\n");
}

export function formatChangeSummary(
  report: ChangeReport,
  outputPath?: string,
): string {
  const { scan } = report;
  const lines = [
    "ChangeImpact — git intelligence (change report)",
    `Base: ${scan.baseOid ?? "(none)"}  Head: ${scan.headOid ?? "(none)"}  Comparison: ${scan.comparison}`,
    `Git: ${scan.gitVersion}`,
    `Files changed: ${scan.fileChangeCount}`,
    `Symbol changes: ${scan.symbolChangeCount}`,
    `Hunks: ${scan.hunkCount}`,
    `Gaps: ${scan.gapCount}`,
  ];

  for (const file of report.files) {
    const target = (file.newPath ?? file.oldPath)?.display ?? file.id;
    const rename =
      file.oldPath !== undefined &&
      file.newPath !== undefined &&
      file.oldPath.display !== file.newPath.display
        ? `${file.oldPath.display} -> ${file.newPath.display}`
        : target;
    const binary = file.binary ? " [binary]" : "";
    lines.push(`  ${file.kind} ${sanitizeTerminal(rename)}${binary}`);
  }

  if (report.symbolChanges.length > 0) {
    lines.push("Symbol changes:");
    for (const change of report.symbolChanges.slice(0, 10)) {
      lines.push(
        `  ${change.kind} ${sanitizeTerminal(change.targetPath.display)} (${change.certainty})`,
      );
    }
    if (report.symbolChanges.length > 10) {
      lines.push(`  … and ${report.symbolChanges.length - 10} more`);
    }
  }

  if (report.gaps.length > 0) {
    lines.push("Top gaps:");
    for (const gap of report.gaps.slice(0, 5)) {
      const location = gap.filePath === undefined ? "" : ` ${sanitizeTerminal(gap.filePath)}`;
      lines.push(`  ${sanitizeTerminal(gap.code)} (${gap.count})${location}`);
    }
  }

  if (outputPath !== undefined) {
    lines.push(`Output: ${outputPath}`);
  }

  return lines.join("\n");
}

export function formatSummary(
  report: GraphSummary,
  outputPath?: string,
): string {
  const { scan } = report;
  const lines = [
    "ChangeImpact — repository intelligence",
    `Files: ${scan.fileCount} (${scan.testFiles} test)`,
    `Symbols: ${scan.symbolCount}`,
    `Edges: ${scan.edgeCount}`,
    `Gaps: ${scan.gapCount}`,
    `Languages: ${[
      ["ts", scan.languages.typescript],
      ["tsx", scan.languages.tsx],
      ["js", scan.languages.javascript],
      ["jsx", scan.languages.jsx],
    ]
      .map(([name, count]) => `${name}=${String(count)}`)
      .join(" ")}`,
    `External imports: ${scan.externalImports}`,
    `Unresolved internal imports: ${scan.unresolvedImports}`,
  ];

  if (report.gaps.length > 0) {
    lines.push("Top gaps:");
    for (const gap of report.gaps.slice(0, 5)) {
      const location = gap.filePath === undefined ? "" : ` ${sanitizeTerminal(gap.filePath)}`;
      lines.push(`  ${sanitizeTerminal(gap.code)} (${gap.count})${location}`);
    }
  }

  if (outputPath !== undefined) {
    lines.push(`Output: ${outputPath}`);
  }

  return lines.join("\n");
}
