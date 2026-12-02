export const LANGUAGES = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
] as const;
export type Language = (typeof LANGUAGES)[number];

export const SOURCE_LANGUAGES = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
] as const;
export type SourceLanguage = (typeof SOURCE_LANGUAGES)[number];

export const FILE_ROLES = ["source", "test", "config"] as const;
export type FileRole = (typeof FILE_ROLES)[number];

export const SYMBOL_KINDS = [
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "variable",
  "method",
  "property",
  "namespace",
] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export const EDGE_KINDS = [
  "import",
  "re-export",
  "type-import",
  "dynamic-import",
  "require",
  "reference",
  "symbol-reference",
  "call",
  "type-reference",
  "package-dep",
] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

export const CERTAINTIES = [
  "confirmed",
  "probable",
  "inferred",
  "unknown",
] as const;
export type Certainty = (typeof CERTAINTIES)[number];

export const GAP_CODES = [
  "dynamic-specifier",
  "unresolved-module",
  "unsupported-file",
  "binary-file",
  "file-too-large",
  "file-limit",
  "scan-depth-limit",
  "scan-error",
  "symlink-skipped",
  "path-escape",
  "project-load-error",
  "parse-error",
  "reference-analysis-truncated",
  "gap-limit",
  "file-not-in-manifest",
  "edge-limit",
  "symbol-limit",
  "package-json-error",
] as const;
export type GapCode = (typeof GAP_CODES)[number];

export interface AnalysisGap {
  code: GapCode;
  filePath?: string;
  detail: string;
  count: number;
}

/**
 * A file accepted by the scanner. `content` is internal to the local pipeline
 * and must never be serialized into a report.
 */
export interface ScannedFile {
  path: string;
  language: Language;
  role: FileRole;
  isTest: boolean;
  size: number;
  contentHash: string;
  content: string;
}

/**
 * The contract between `repo-intel` and `analyzer-ts`. The analyzer must not
 * read any repository file that is not present here.
 */
export interface ScanManifest {
  root: string;
  files: ScannedFile[];
  gaps: AnalysisGap[];
  scannerVersion: string;
}

export interface FileNode {
  id: string;
  path: string;
  language: SourceLanguage;
  contentHash: string;
  loc: number;
  isTest: boolean;
  packageName?: string;
}

export interface SymbolNode {
  id: string;
  fileId: string;
  path: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  defaultExport: boolean;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
  signatureHash: string;
  bodyHash: string;
}

export interface DependencyEdge {
  id: string;
  fromId: string;
  toId: string;
  fromType: "file" | "symbol";
  toType: "file" | "symbol";
  kind: EdgeKind;
  certainty: Certainty;
  confidence: number;
  resolved: boolean;
  specifier?: string;
  spanStart?: number;
  spanEnd?: number;
}

export interface AnalysisStats {
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  fileEdgeCount: number;
  symbolEdgeCount: number;
  externalImports: number;
  unresolvedImports: number;
}

export interface AnalysisArtifacts {
  files: FileNode[];
  symbols: SymbolNode[];
  edges: DependencyEdge[];
  gaps: AnalysisGap[];
  stats: AnalysisStats;
  analyzerVersion: string;
}
