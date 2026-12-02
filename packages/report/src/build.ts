import type {
  AnalysisArtifacts,
  AnalysisGap,
  ScanManifest,
  SourceLanguage,
} from "@changeimpact/core";
import {
  GraphSummarySchema,
  type GraphSummary,
  type GraphSummaryEdge,
  type GraphSummaryFile,
  type GraphSummaryGap,
  type GraphSummarySymbol,
} from "./schema.js";
import { stableStringify } from "./stable-json.js";

export const TOOL_VERSION = "0.1.0";

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeGap(gap: AnalysisGap, root: string): GraphSummaryGap {
  const replacements = [
    root,
    root.replaceAll("\\", "/"),
    root.replaceAll("/", "\\"),
  ].filter((value) => value.length > 1);

  let detail = gap.detail;
  for (const replacement of replacements) {
    detail = detail.replaceAll(replacement, ".");
  }
  // Defense in depth: never serialize a Windows absolute path from a
  // diagnostic, even when it lies outside the scanned root.
  detail = detail
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, "<absolute-path>")
    .replace(
      /\/(?:home|Users|tmp|var|opt|usr|private|root)\/[^\s"'<>]+/g,
      "<absolute-path>",
    );

  const result: GraphSummaryGap = {
    code: gap.code,
    detail: detail.slice(0, 500),
    count: gap.count,
  };
  if (gap.filePath !== undefined) {
    result.filePath = gap.filePath;
  }
  return result;
}

function languageCounts(files: GraphSummaryFile[]): Record<SourceLanguage, number> {
  const counts: Record<SourceLanguage, number> = {
    typescript: 0,
    tsx: 0,
    javascript: 0,
    jsx: 0,
  };
  for (const file of files) {
    counts[file.language] += 1;
  }
  return counts;
}

export function buildGraphSummary(
  manifest: ScanManifest,
  artifacts: AnalysisArtifacts,
): GraphSummary {
  const files: GraphSummaryFile[] = [...artifacts.files]
    .sort((a, b) => compareCodeUnits(a.path, b.path))
    .map((file) => {
      const result: GraphSummaryFile = {
        id: file.id,
        path: file.path,
        language: file.language,
        contentHash: file.contentHash,
        loc: file.loc,
        isTest: file.isTest,
      };
      if (file.packageName !== undefined) {
        result.packageName = file.packageName;
      }
      return result;
    });

  const symbols: GraphSummarySymbol[] = [...artifacts.symbols]
    .sort(
      (a, b) =>
        compareCodeUnits(a.path, b.path) ||
        a.startOffset - b.startOffset ||
        compareCodeUnits(a.kind, b.kind) ||
        compareCodeUnits(a.id, b.id),
    )
    .map((symbol) => ({
      id: symbol.id,
      fileId: symbol.fileId,
      path: symbol.path,
      name: symbol.name,
      qualifiedName: symbol.qualifiedName,
      kind: symbol.kind,
      exported: symbol.exported,
      defaultExport: symbol.defaultExport,
      startLine: symbol.startLine,
      startColumn: symbol.startColumn,
      endLine: symbol.endLine,
      endColumn: symbol.endColumn,
      startOffset: symbol.startOffset,
      endOffset: symbol.endOffset,
      signatureHash: symbol.signatureHash,
      bodyHash: symbol.bodyHash,
    }));

  const edges: GraphSummaryEdge[] = [...artifacts.edges]
    .sort(
      (a, b) =>
        compareCodeUnits(a.fromId, b.fromId) ||
        compareCodeUnits(a.toId, b.toId) ||
        compareCodeUnits(a.kind, b.kind) ||
        (a.spanStart ?? -1) - (b.spanStart ?? -1) ||
        compareCodeUnits(a.id, b.id),
    )
    .map((edge) => {
      const result: GraphSummaryEdge = {
        id: edge.id,
        fromId: edge.fromId,
        toId: edge.toId,
        fromType: edge.fromType,
        toType: edge.toType,
        kind: edge.kind,
        certainty: edge.certainty,
        confidence: edge.confidence,
        resolved: edge.resolved,
      };
      if (edge.specifier !== undefined) {
        result.specifier = edge.specifier;
      }
      if (edge.spanStart !== undefined) {
        result.spanStart = edge.spanStart;
      }
      if (edge.spanEnd !== undefined) {
        result.spanEnd = edge.spanEnd;
      }
      return result;
    });

  const gaps: GraphSummaryGap[] = [...manifest.gaps, ...artifacts.gaps]
    .map((gap) => sanitizeGap(gap, manifest.root))
    .sort(
      (a, b) =>
        compareCodeUnits(a.code, b.code) ||
        compareCodeUnits(a.filePath ?? "", b.filePath ?? "") ||
        compareCodeUnits(a.detail, b.detail),
    );

  const summary: GraphSummary = {
    schemaVersion: "1.0",
    tool: {
      name: "changeimpact",
      version: TOOL_VERSION,
      phase: "repository-intelligence",
    },
    scan: {
      scannerVersion: manifest.scannerVersion,
      analyzerVersion: artifacts.analyzerVersion,
      fileCount: files.length,
      symbolCount: symbols.length,
      edgeCount: edges.length,
      gapCount: gaps.length,
      testFiles: files.filter((file) => file.isTest).length,
      externalImports: artifacts.stats.externalImports,
      unresolvedImports: artifacts.stats.unresolvedImports,
      languages: languageCounts(files),
    },
    files,
    symbols,
    edges,
    gaps,
  };

  return GraphSummarySchema.parse(summary);
}

export function stringifyGraphSummary(summary: GraphSummary): string {
  return stableStringify(summary);
}
