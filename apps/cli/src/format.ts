import type { ChangeReport, GraphSummary } from "@changeimpact/report";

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
    lines.push(`  ${file.kind} ${rename}${binary}`);
  }

  if (report.symbolChanges.length > 0) {
    lines.push("Symbol changes:");
    for (const change of report.symbolChanges.slice(0, 10)) {
      lines.push(
        `  ${change.kind} ${change.targetPath.display} (${change.certainty})`,
      );
    }
    if (report.symbolChanges.length > 10) {
      lines.push(`  … and ${report.symbolChanges.length - 10} more`);
    }
  }

  if (report.gaps.length > 0) {
    lines.push("Top gaps:");
    for (const gap of report.gaps.slice(0, 5)) {
      const location = gap.filePath === undefined ? "" : ` ${gap.filePath}`;
      lines.push(`  ${gap.code} (${gap.count})${location}`);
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
      const location = gap.filePath === undefined ? "" : ` ${gap.filePath}`;
      lines.push(`  ${gap.code} (${gap.count})${location}`);
    }
  }

  if (outputPath !== undefined) {
    lines.push(`Output: ${outputPath}`);
  }

  return lines.join("\n");
}
