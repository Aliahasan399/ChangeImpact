/**
 * ADR-030 §25–§27 change assembly (T7): fold classified raw records,
 * synthesized entries and parsed patch sections into a deterministic
 * `GitChangeSet` with always-present `modeChanged`, per-file gaps as the
 * source of truth, an ordered counted-once changeset gap projection, and
 * complete statistics. Assembly is atomic — any unaccounted record or
 * gap-budget breach throws instead of returning a partial changeset.
 */
import {
  ChangeImpactError,
  changeSetId,
  fileChangeId,
  hunkId,
  type AnalysisGap,
  type ComparisonMode,
  type FileChange,
  type FileChangeKind,
  type GapCode,
  type GitChangeSet,
  type GitChangeSetStats,
  type RawPath,
} from "@changeimpact/core";
import type { SynthesizedChange } from "./patch-feed.js";
import type { ParsedHunk, PatchSection } from "./patch.js";
import type { RawDiffRecord } from "./raw-diff.js";

const GAP_CODE_BY_DETAIL: Readonly<Record<string, GapCode>> = {
  "raw-status-X": "git-unknown-status",
  "mode-160000": "submodule-unsupported",
  "status-T": "type-changed",
  "mode-120000": "symlink-change",
  "same-oid-mode-change": "mode-only-change",
  "blob-size-exceeds-maxBlobBytes": "file-too-large",
  "binary-marker": "binary-diff",
};

export interface AssembleChangeSetInput {
  /** Canonical-order records from the raw-diff parser (with spans retained upstream). */
  readonly records: readonly RawDiffRecord[];
  /** Parsed sections for fed records (T6 output), keyed by record identity. */
  readonly sections: readonly PatchSection[];
  /** Synthesized entries from classification (T5 output). */
  readonly synthesized: readonly SynthesizedChange[];
  readonly baseSnapshotId: string;
  readonly headSnapshotId: string;
  readonly comparison: ComparisonMode;
  readonly mergeBase?: string;
  readonly maxGaps: number;
}

function pathsOf(
  record: RawDiffRecord,
): { oldPath?: RawPath; newPath?: RawPath; primary: RawPath } {
  if (record.kind === "rename" || record.kind === "copy") {
    return { oldPath: record.oldPath, newPath: record.newPath, primary: record.newPath };
  }
  if (record.kind === "add") {
    return { newPath: record.path, primary: record.path };
  }
  if (record.kind === "delete") {
    return { oldPath: record.path, primary: record.path };
  }
  return { oldPath: record.path, newPath: record.path, primary: record.path };
}

function fedKind(record: RawDiffRecord): FileChangeKind {
  switch (record.status) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified";
  }
}

/**
 * Assemble the deterministic `GitChangeSet` for one commit-to-commit
 * comparison. Every input record must be accounted for exactly once —
 * either as a fed section or as a synthesized entry.
 */
export function assembleGitChangeSet(input: AssembleChangeSetInput): GitChangeSet {
  const { records, sections, synthesized, maxGaps } = input;
  if (!Number.isSafeInteger(maxGaps) || maxGaps < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid maxGaps bound for change assembly.");
  }
  const setId = changeSetId(input.baseSnapshotId, input.headSnapshotId, input.comparison);

  const sectionByRecord = new Map<RawDiffRecord, PatchSection>();
  for (const section of sections) {
    if (sectionByRecord.has(section.record)) {
      throw new ChangeImpactError("E_GIT", "Duplicate patch section in change assembly.");
    }
    sectionByRecord.set(section.record, section);
  }
  const synthesizedByRecord = new Map<RawDiffRecord, SynthesizedChange>();
  for (const entry of synthesized) {
    if (synthesizedByRecord.has(entry.record)) {
      throw new ChangeImpactError("E_GIT", "Duplicate synthesized entry in change assembly.");
    }
    synthesizedByRecord.set(entry.record, entry);
  }
  const recordSet = new Set(records);
  for (const record of sectionByRecord.keys()) {
    if (!recordSet.has(record)) {
      throw new ChangeImpactError("E_GIT", "Patch section references an unknown record.");
    }
  }
  for (const record of synthesizedByRecord.keys()) {
    if (!recordSet.has(record)) {
      throw new ChangeImpactError("E_GIT", "Synthesized entry references an unknown record.");
    }
  }

  const stats: GitChangeSetStats = {
    added: 0,
    deleted: 0,
    modified: 0,
    renamed: 0,
    copied: 0,
    typeChanged: 0,
    modeOnly: 0,
    unsupported: 0,
    fed: sections.length,
    binary: 0,
    hunks: 0,
    unmappedLineRanges: 0,
  };
  const files: FileChange[] = [];
  const projectedGaps: AnalysisGap[] = [];

  for (const record of records) {
    const section = sectionByRecord.get(record);
    const synth = synthesizedByRecord.get(record);
    if (section !== undefined && synth !== undefined) {
      throw new ChangeImpactError(
        "E_GIT",
        "Record is both fed and synthesized in change assembly.",
      );
    }
    if (section === undefined && synth === undefined) {
      throw new ChangeImpactError(
        "E_GIT",
        "Record is unaccounted for in change assembly.",
      );
    }

    const { oldPath, newPath, primary } = pathsOf(record);
    const kind: FileChangeKind =
      synth !== undefined ? synth.changeKind : fedKind(record);
    const id = fileChangeId(setId, primary.rawDigest, kind);

    const gaps: AnalysisGap[] = [];
    if (section?.binary) {
      gaps.push({
        code: "binary-diff",
        detail: "binary-marker",
        count: 1,
        filePath: primary.display,
      });
    }
    if (synth?.gapDetail != null) {
      const code = GAP_CODE_BY_DETAIL[synth.gapDetail];
      if (code === undefined) {
        throw new ChangeImpactError(
          "E_GIT",
          `Unknown synthesized gap detail: ${synth.gapDetail}`,
        );
      }
      gaps.push({ code, detail: synth.gapDetail, count: 1, filePath: primary.display });
    }

    const hunks =
      section?.hunks.map((hunk: ParsedHunk) => ({
        id: hunkId(id, hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines),
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
      })) ?? [];

    const file: FileChange = {
      id,
      kind,
      ...(oldPath !== undefined ? { oldPath } : {}),
      ...(newPath !== undefined ? { newPath } : {}),
      ...(record.oldOid !== null ? { oldOid: record.oldOid } : {}),
      ...(record.newOid !== null ? { newOid: record.newOid } : {}),
      ...(record.oldMode !== null ? { oldMode: record.oldMode } : {}),
      ...(record.newMode !== null ? { newMode: record.newMode } : {}),
      modeChanged:
        record.oldMode !== null &&
        record.newMode !== null &&
        record.oldMode !== record.newMode,
      ...((record.kind === "rename" || record.kind === "copy")
        ? { similarity: record.similarity }
        : {}),
      ...(record.kind === "copy" ? { copySource: record.oldPath } : {}),
      binary: section?.binary ?? false,
      hunks,
      gaps,
    };
    files.push(file);
    projectedGaps.push(...gaps);

    switch (kind) {
      case "added":
        stats.added += 1;
        break;
      case "deleted":
        stats.deleted += 1;
        break;
      case "modified":
        stats.modified += 1;
        break;
      case "renamed":
        stats.renamed += 1;
        break;
      case "copied":
        stats.copied += 1;
        break;
      case "type-changed":
        stats.typeChanged += 1;
        break;
      case "mode-only":
        stats.modeOnly += 1;
        break;
      case "unsupported":
        stats.unsupported += 1;
        break;
    }
    if (file.binary) stats.binary += 1;
    stats.hunks += hunks.length;
  }

  if (projectedGaps.length > maxGaps) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Projected gap count ${projectedGaps.length} exceeds maxGaps ${maxGaps}.`,
    );
  }

  return {
    id: setId,
    baseSnapshotId: input.baseSnapshotId,
    headSnapshotId: input.headSnapshotId,
    comparison: input.comparison,
    ...(input.mergeBase !== undefined ? { mergeBase: input.mergeBase } : {}),
    files,
    stats,
    gaps: projectedGaps,
  };
}
