/**
 * `change-report@1.0` builder (ADR-028, M2-7): projects engine change
 * analysis outputs (core types only — no engine dependency) into the strict
 * report schema with deterministic ordering and sanitized gaps. Arrays are
 * pre-sorted here; `stableStringify` then only sorts object keys. No
 * timestamps, host paths, or source content are serialized. Numeric
 * confidence weights are never projected (only `certainty` +
 * `confidenceBasis` survive, per ADR-026/028).
 *
 * Top-level gaps are the change-centric sources: assembled change-set gaps
 * plus symbol-mapping gaps, exact-duplicate tuples collapsed once, then
 * sorted. Per-snapshot scan/analyzer gaps stay on the engine result
 * (manifests/artifacts) and are not serialized here.
 */
import {
  ChangeImpactError,
  type AnalysisGap,
  type ComparisonMode,
  type EffectiveLimits,
  type FileChange,
  type GitChangeSet,
  type Snapshot,
  type SymbolChange,
} from "@changeimpact/core";
import { TOOL_VERSION } from "./build.js";
import {
  ChangeReportSchema,
  type ChangeReport,
  type ChangeReportFile,
  type ChangeReportSymbolChange,
} from "./change-schema.js";
import { stableStringify } from "./stable-json.js";

export interface ChangeReportBuildInput {
  readonly analysisId: string;
  readonly baseSnapshot: Snapshot;
  readonly headSnapshot: Snapshot;
  /** Effective (post merge-base selection) base OID recorded in the report. */
  readonly effectiveBaseOid: string;
  readonly headOid: string;
  readonly gitVersion: string;
  readonly comparison: ComparisonMode;
  readonly effectiveLimits: EffectiveLimits;
  readonly changeSet: GitChangeSet;
  readonly symbolChanges: readonly SymbolChange[];
  readonly symbolMappingGaps?: readonly AnalysisGap[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Same defense-in-depth as the graph-summary sanitizer, minus a host root. */
export function sanitizeReportDetail(detail: string): string {
  return detail
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, "<absolute-path>")
    .replace(
      /\/(?:home|Users|tmp|var|opt|usr|private|root)\/[^\s"'<>]+/g,
      "<absolute-path>",
    )
    .slice(0, 500);
}

export function sanitizeReportGap(gap: AnalysisGap): AnalysisGap {
  const detail = sanitizeReportDetail(gap.detail);
  return gap.filePath === undefined
    ? { code: gap.code, detail, count: gap.count }
    : { code: gap.code, detail, count: gap.count, filePath: gap.filePath };
}

export function compareReportGaps(a: AnalysisGap, b: AnalysisGap): number {
  return (
    compareCodeUnits(a.code, b.code) ||
    compareCodeUnits(a.filePath ?? "", b.filePath ?? "") ||
    compareCodeUnits(a.detail, b.detail) ||
    a.count - b.count
  );
}

/** Merge gap sources exact-duplicate-free (after sanitization), sorted. */
export function mergeReportGaps(
  sources: readonly (readonly AnalysisGap[])[],
): AnalysisGap[] {
  const seen = new Set<string>();
  const merged: AnalysisGap[] = [];
  for (const gap of sources.flat()) {
    const clean = sanitizeReportGap(gap);
    const key = `${clean.code}\u0001${clean.filePath ?? ""}\u0001${clean.detail}\u0001${clean.count}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
  }
  merged.sort(compareReportGaps);
  return merged;
}

function primaryDisplay(file: FileChange): string {
  return (file.newPath ?? file.oldPath)?.display ?? "";
}

function projectFile(file: FileChange): ChangeReportFile {
  const hunks = [...file.hunks]
    .sort(
      (a, b) =>
        a.oldStart - b.oldStart ||
        a.oldLines - b.oldLines ||
        a.newStart - b.newStart ||
        a.newLines - b.newLines ||
        compareCodeUnits(a.id, b.id),
    )
    .map((hunk) => ({
      id: hunk.id,
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
    }));
  return {
    id: file.id,
    kind: file.kind,
    ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
    ...(file.newPath !== undefined ? { newPath: file.newPath } : {}),
    ...(file.oldOid !== undefined ? { oldOid: file.oldOid } : {}),
    ...(file.newOid !== undefined ? { newOid: file.newOid } : {}),
    ...(file.oldMode !== undefined ? { oldMode: file.oldMode } : {}),
    ...(file.newMode !== undefined ? { newMode: file.newMode } : {}),
    modeChanged: file.modeChanged,
    ...(file.similarity !== undefined ? { similarity: file.similarity } : {}),
    ...(file.copySource !== undefined ? { copySource: file.copySource } : {}),
    binary: file.binary,
    hunks,
    gaps: file.gaps.map(sanitizeReportGap).sort(compareReportGaps),
  };
}

function projectSymbolChange(change: SymbolChange): ChangeReportSymbolChange {
  return {
    id: change.id,
    changeId: change.changeId,
    ...(change.hunkId !== undefined ? { hunkId: change.hunkId } : {}),
    targetPath: change.targetPath,
    ...(change.symbolId !== undefined ? { symbolId: change.symbolId } : {}),
    ...(change.oldSymbolId !== undefined ? { oldSymbolId: change.oldSymbolId } : {}),
    ...(change.newSymbolId !== undefined ? { newSymbolId: change.newSymbolId } : {}),
    kind: change.kind,
    certainty: change.certainty,
    confidenceBasis: sanitizeReportDetail(change.confidenceBasis),
    ...(change.lineRange !== undefined ? { lineRange: change.lineRange } : {}),
    ...(change.alsoMatched !== undefined && change.alsoMatched.length > 0
      ? { alsoMatched: [...change.alsoMatched] }
      : {}),
    ...(change.evidenceRefs !== undefined && change.evidenceRefs.length > 0
      ? { evidenceRefs: [...change.evidenceRefs] }
      : {}),
  };
}

export function buildChangeReport(input: ChangeReportBuildInput): ChangeReport {
  if (input.baseSnapshot.repositoryId !== input.headSnapshot.repositoryId) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Base and head snapshots belong to different repositories.",
    );
  }
  if (input.changeSet.baseSnapshotId !== input.baseSnapshot.id ||
      input.changeSet.headSnapshotId !== input.headSnapshot.id) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Change set snapshot IDs do not match the supplied snapshots.",
    );
  }

  const files = [...input.changeSet.files]
    .sort(
      (a, b) =>
        compareCodeUnits(primaryDisplay(a), primaryDisplay(b)) ||
        compareCodeUnits(a.kind, b.kind) ||
        compareCodeUnits(a.id, b.id),
    )
    .map(projectFile);

  const symbolChanges = [...input.symbolChanges]
    .sort(
      (a, b) =>
        compareCodeUnits(a.targetPath.display, b.targetPath.display) ||
        compareCodeUnits(a.changeId, b.changeId) ||
        compareCodeUnits(a.kind, b.kind) ||
        compareCodeUnits(a.symbolId ?? "", b.symbolId ?? "") ||
        compareCodeUnits(a.id, b.id),
    )
    .map(projectSymbolChange);

  const gaps = mergeReportGaps([input.changeSet.gaps, input.symbolMappingGaps ?? []]);
  const hunkCount = files.reduce((sum, file) => sum + file.hunks.length, 0);

  const report: ChangeReport = {
    schemaVersion: "1.0",
    tool: {
      name: "changeimpact",
      version: TOOL_VERSION,
      phase: "git-intelligence",
    },
    scan: {
      analysisId: input.analysisId,
      baseSnapshotId: input.baseSnapshot.id,
      headSnapshotId: input.headSnapshot.id,
      repositoryId: input.baseSnapshot.repositoryId,
      baseOid: input.effectiveBaseOid,
      headOid: input.headOid,
      gitVersion: input.gitVersion,
      comparison: input.comparison,
      fileChangeCount: files.length,
      symbolChangeCount: symbolChanges.length,
      hunkCount,
      gapCount: gaps.length,
      effectiveLimits: { ...input.effectiveLimits },
    },
    files,
    symbolChanges,
    gaps,
  };

  return ChangeReportSchema.parse(report);
}

export function stringifyChangeReport(report: ChangeReport): string {
  return stableStringify(report);
}
