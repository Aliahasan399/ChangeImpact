import type { GitConfig } from "./config.js";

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
  "git-error",
  "dirty-worktree",
  "binary-diff",
  "symlink-change",
  "submodule-unsupported",
  "type-changed",
  "mode-only-change",
  "git-unknown-status",
  "untracked-files-skipped",
  "rename-ambiguous",
  "ambiguous-symbol-match",
  "unstable-symbol-match",
  "staged-add-deleted-in-worktree",
  "path-collision",
  "unmapped-line-range",
  "traversal-truncated",
  "unknown-edge",
  "history-unavailable",
  "history-shallow",
  "scope-excluded",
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

// --- Phase 2 contracts (ADR-023 through ADR-029) ---

export const GIT_MODES = [
  "file",
  "executable",
  "symlink",
  "submodule",
  "unknown",
] as const;
export type GitMode = (typeof GIT_MODES)[number];

export const SNAPSHOT_KINDS = ["commit", "working-tree"] as const;
export type SnapshotKind = (typeof SNAPSHOT_KINDS)[number];

export const COMPARISON_MODES = ["merge-base", "direct"] as const;
export type ComparisonMode = (typeof COMPARISON_MODES)[number];

export const FILE_CHANGE_KINDS = [
  "added",
  "deleted",
  "modified",
  "renamed",
  "copied",
  "type-changed",
  "mode-only",
  "unsupported",
] as const;
export type FileChangeKind = (typeof FILE_CHANGE_KINDS)[number];

export const SYMBOL_CHANGE_KINDS = [
  "symbol-added",
  "symbol-deleted",
  "signature-changed",
  "export-changed",
  "body-changed",
  "comment-only",
  "file-level",
] as const;
export type SymbolChangeKind = (typeof SYMBOL_CHANGE_KINDS)[number];

export interface RawPath {
  display: string;
  rawBase64: string;
  rawDigest: string;
}

export interface RepositoryIdentity {
  id: string;
  provider: "local";
  rootDigest: string;
  remote?: {
    host: string;
    owner: string;
    name: string;
    urlHash: string;
  };
}

export interface GitTreeEntry {
  path: RawPath;
  /** Git object referenced by the tree entry (blob OID or submodule commit OID). */
  objectRef: string;
  blobOid?: string;
  mode: GitMode;
  size: number;
}

export interface Snapshot {
  id: string;
  repositoryId: string;
  kind: SnapshotKind;
  commitSha?: string;
  dirty: boolean;
  includeUntracked: boolean;
  treeDigest: string;
  tree: GitTreeEntry[];
  gaps: AnalysisGap[];
}

export interface SnapshotRequest {
  root: string;
  base: string;
  head: string;
  comparison: ComparisonMode;
  includeUntracked: boolean;
  gitConfig: GitConfig;
}

export interface Hunk {
  id: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

export interface FileChange {
  id: string;
  kind: FileChangeKind;
  oldPath?: RawPath;
  newPath?: RawPath;
  oldOid?: string;
  newOid?: string;
  oldMode?: GitMode;
  newMode?: GitMode;
  /** ADR-030 §25: always present on assembled changes. */
  modeChanged: boolean;
  similarity?: number;
  copySource?: RawPath;
  binary: boolean;
  hunks: Hunk[];
  gaps: AnalysisGap[];
}

export interface GitChangeSetStats {
  added: number;
  deleted: number;
  modified: number;
  renamed: number;
  copied: number;
  typeChanged: number;
  modeOnly: number;
  unsupported: number;
  /** Records actually fed to patch generation (binary ≤ fed). */
  fed: number;
  binary: number;
  hunks: number;
  unmappedLineRanges: number;
}

export interface GitChangeSet {
  id: string;
  baseSnapshotId: string;
  headSnapshotId: string;
  comparison: ComparisonMode;
  mergeBase?: string;
  files: FileChange[];
  stats: GitChangeSetStats;
  gaps: AnalysisGap[];
}

export interface LineRange {
  start: number;
  end: number;
}

export interface SymbolChange {
  id: string;
  changeId: string;
  hunkId?: string;
  targetPath: RawPath;
  symbolId?: string;
  oldSymbolId?: string;
  newSymbolId?: string;
  kind: SymbolChangeKind;
  certainty: Certainty;
  confidenceBasis: string;
  lineRange?: LineRange;
  alsoMatched?: string[];
  evidenceRefs?: string[];
}

export interface EffectiveLimits {
  maxFileBytes: number;
  maxBlobBytes: number;
  maxGaps: number;
  maxSymbolMatchesPerHunk: number;
  maxRenameCandidates: number;
}

// --- Phase 3 contracts (ADR-008, ANALYSIS_ENGINE §8) ---

export const IMPACT_CLASSIFICATIONS = [
  "direct",
  "transitive",
  "public-surface",
  "test-only",
  "unknown",
] as const;
export type ImpactClassification = (typeof IMPACT_CLASSIFICATIONS)[number];

export const IMPACT_TARGET_TYPES = ["file", "symbol"] as const;
export type ImpactTargetType = (typeof IMPACT_TARGET_TYPES)[number];

export const EVIDENCE_KINDS = [
  "import-specifier",
  "export-declaration",
  "symbol-reference",
  "type-reference",
  "call-expression",
  "git-hunk",
  "package-dependency",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/**
 * One evidence hop: the analyzer edge that proves a traversal step.
 * Spans are head-snapshot file offsets (no source content is stored).
 */
export interface Evidence {
  id: string;
  kind: EvidenceKind;
  filePath: string;
  edgeId: string;
  certainty: Certainty;
  confidence: number;
  spanStart?: number;
  spanEnd?: number;
  specifier?: string;
}

/**
 * A reached dependent of a changed seed node. `confidence` is the
 * bottleneck (minimum edge confidence) along the selected primary
 * evidence path; `unknown` findings are listed but never scored
 * (confidence 0). Alternative equal-best paths are not persisted (§8.2.1).
 */
export interface ImpactFinding {
  id: string;
  targetType: ImpactTargetType;
  targetId: string;
  targetPath: string;
  classification: ImpactClassification;
  depth: number;
  certainty: Certainty;
  confidence: number;
  /** Seed node id the selected primary path starts from. */
  seedId: string;
  /** Primary evidence path: edge ids ordered seed → target. */
  evidencePath: string[];
  /** Evidence ids aligned with `evidencePath` positions. */
  evidenceRefs: string[];
}

export interface ImpactStats {
  seedCount: number;
  /** Nodes finalized by traversal across all passes (seeds counted once). */
  visitedNodes: number;
  findingCount: number;
  /** True when a depth/node limit truncated traversal (partial results). */
  partial: boolean;
}

export interface ImpactResult {
  findings: ImpactFinding[];
  evidence: Evidence[];
  gaps: AnalysisGap[];
  stats: ImpactStats;
}

// --- Phase 4 contracts (ADR-031) ---

export const TEST_FRAMEWORKS = [
  "vitest",
  "jest",
  "mocha",
  "node-test",
  "playwright",
  "unknown",
] as const;
export type TestFramework = (typeof TEST_FRAMEWORKS)[number];

/** Deterministic test-file discovery record (ADR-031 §1). */
export interface TestFileInfo {
  fileId: string;
  path: string;
  rawPath?: RawPath;
  framework: TestFramework;
  /** e.g. `path:test-suffix`, `path:__tests__`, `import:vitest+call:test`. */
  detectionReasons: string[];
  /** Suite/test declaration names where reliably extracted (capped). */
  declarations: string[];
}

export type TestMappingTier = 1 | 2 | 4;


export interface TestRecommendation {
  id: string;
  findingId: string;
  targetType: ImpactTargetType;
  targetId: string;
  targetPath: string;
  testFileId: string;
  testPath: string;
  tier: TestMappingTier;
  certainty: Certainty;
  confidence: number;
  basis: TestRecommendationBasis;
  /** Finding depth (ranking distance, ADR-031 R11). */
  graphDistance: number;
  cochangeCount?: number;
  evidenceRefs?: string[];
}

export const TEST_RECOMMENDATION_BASES = [
  "symbol-reference",
  "file-import",
  "path-convention",
  "cochange",
] as const;
export type TestRecommendationBasis = (typeof TEST_RECOMMENDATION_BASES)[number];

export const TEST_GAP_REASONS = ["no-mapping", "weak-mapping-only"] as const;
export type TestGapReason = (typeof TEST_GAP_REASONS)[number];

export const COVERAGE_STATES = [
  "not-provided",
  "observed-uncovered",
  "observed-covered",
  "partially-mapped",
  "stale",
  "no-coverage-data",
] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

export interface TestGapFinding {
  id: string;
  findingId: string;
  targetType: ImpactTargetType;
  targetId: string;
  targetPath: string;
  reason: TestGapReason;
  coverageState: CoverageState;
}

export interface TestIntelligenceResult {
  testFiles: TestFileInfo[];
  recommendations: TestRecommendation[];
  testGaps: TestGapFinding[];
  /** Evidence rows for Tier 1 edges referenced by recommendations. */
  evidence: Evidence[];
  gaps: AnalysisGap[];
}

export type CoverageFormat = "istanbul" | "v8";
export type CoverageStatus = "not-provided" | "valid" | "partially-mapped";

export interface CoverageFileObservation {
  path: string;
  format: CoverageFormat;
  stale: boolean;
  /** Istanbul: covered/total statements. V8: covered offset-units (UTF-16 code units, matching analyzer spans) / file length. */
  fraction: number | null;
}

export interface SymbolCoverageObservation {
  symbolId: string;
  path: string;
  /** Null when no countable data exists in the symbol span. */
  fraction: number | null;
  state:
    | "observed-covered"
    | "observed-uncovered"
    | "partially-mapped"
    | "stale"
    | "no-coverage-data";
  /** Always `runtime-observed` when coverage was supplied (ADR-031). */
  provenance: "runtime-observed";
}

export interface CoverageResult {
  status: CoverageStatus;
  format?: CoverageFormat;
  /** SHA-256 of the raw supplied artifact bytes. */
  artifactDigest?: string;
  files: CoverageFileObservation[];
  symbols: SymbolCoverageObservation[];
  gaps: AnalysisGap[];
}

export const RISK_BANDS = ["low", "medium", "high", "critical"] as const;
export type RiskBand = (typeof RISK_BANDS)[number];

export const RISK_FACTOR_IDS = [
  "changeSeverity",
  "fanIn",
  "transitiveReach",
  "testGap",
  "publicSurface",
  "historicalChurn",
] as const;
export type RiskFactorId = (typeof RISK_FACTOR_IDS)[number];

export interface RiskFactorAssessment {
  id: RiskFactorId;
  rawValue: number;
  normalized: number;
  weight: number;
  contribution: number;
  evidenceIds: string[];
}

/**
 * One provisional per-finding risk assessment (`risk-model/0.1`, ADR-031).
 * Scores are relative explainability aids — not failure probabilities,
 * not security severities, not cross-repository benchmarks.
 */
export interface RiskAssessment {
  id: string;
  findingId: string;
  score: number;
  band: RiskBand;
  modelVersion: string;
  mode: "full" | "reduced";
  factors: RiskFactorAssessment[];
}

/** One commit's touched paths in bounded history (no messages/authors). */
export interface CommitHistoryEntry {
  oid: string;
  paths: RawPath[];
}

export interface CommitHistory {
  /** Newest first (topo order), at most the requested window. */
  commits: CommitHistoryEntry[];
  shallow: boolean;
}
