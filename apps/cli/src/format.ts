import type { GraphSummary } from "@changeimpact/report";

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
