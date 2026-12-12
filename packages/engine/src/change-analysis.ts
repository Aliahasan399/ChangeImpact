/**
 * Stage 4 engine composition (ADR-023/025/030): `runChangeAnalysis()` is the
 * single application-level workflow for change analysis. It orchestrates
 * existing Git Intelligence capabilities — repository open and snapshot
 * identity, effective-base selection, span-retaining raw diff, bounded patch
 * feed, patch grammar parsing, and change assembly — and composes the
 * ADR-025 `analysisId`. It performs no Git execution itself: every Git
 * process goes through `@changeimpact/git-intel`.
 *
 * Commit mode (`head` is a ref/OID) is atomic: any stage failure propagates
 * its typed error and no partial result is returned.
 *
 * Worktree mode (`head === "WORKING_TREE"`, ADR-025): the head commit is
 * pinned, worktree files are captured through `scanRepository`, status/diff
 * are observed through the git-intel probe, and the capture is re-validated
 * (path set + content hashes + pinned OID) afterwards. A mismatch discards
 * the attempt and retries within `worktreeConsistencyRetries`; exhaustion
 * fails with `E_GIT_WORKTREE_CHANGED`. Captured bytes from the accepted
 * scan are authoritative — this is a before/after consistency-checked
 * observation, never an atomic filesystem snapshot. Worktree patch hunks
 * are not produced in this milestone (patch/symbol layers for worktree
 * content belong to the M2-6/M2-7 integration); files carry classification,
 * binary flags (old-blob NUL sniff + captured-content sniff), and gaps.
 */
import {
  analysisId,
  effectiveLimitsHash,
  gitConfigHash,
  resolveGitConfig,
  resolveScanConfig,
  type AnalysisId,
  type AnalysisGap,
  type ComparisonMode,
  type GitChangeSet,
  type GitConfigInput,
  type RawPath,
  type ScanConfigInput,
  type Snapshot,
} from "@changeimpact/core";
import { ChangeImpactError } from "@changeimpact/core";
import {
  assembleGitChangeSet,
  classifyRawRecords,
  compareRawDiffRecords,
  GitRepository,
  parsePatchSections,
  readPatchFeed,
  selectEffectiveBase,
  type PatchSection,
  type RawDiffRecord,
  type SynthesizedChange,
  GIT_INTEL_VERSION,
} from "@changeimpact/git-intel";
import type { ScanManifest } from "@changeimpact/core";
import { createHash } from "node:crypto";
import { scanRepository } from "@changeimpact/repo-intel";
import { TOOL_VERSION } from "@changeimpact/report";

export interface RunChangeAnalysisOptions {
  /** Repository root (or a directory inside it). */
  readonly root: string;
  /** Base ref/OID as accepted by `GitRepository.resolveCommit`. */
  readonly base: string;
  /**
   * Head ref/OID, or the exact sentinel `"WORKING_TREE"` for ADR-025
   * worktree-head semantics (pinned HEAD commit + captured worktree files).
   */
  readonly head: string;
  /** Defaults to `gitConfig.comparison` (`merge-base`). */
  readonly comparison?: ComparisonMode;
  readonly gitConfig?: GitConfigInput;
  readonly scanConfig?: ScanConfigInput;
  /** Explicit Git executable (canonicalized by git-intel resolution). */
  readonly gitExecutable?: string;
  /**
   * Observability/test seam invoked after each worktree capture scan,
   * before the probe observation. Not used for commit-mode analysis.
   */
  readonly onWorktreeCaptureAttempt?: (
    attempt: number,
  ) => void | Promise<void>;
}

export interface RunChangeAnalysisResult {
  readonly changeSet: GitChangeSet;
  readonly analysisId: AnalysisId;
  readonly baseSnapshot: Snapshot;
  readonly headSnapshot: Snapshot;
  readonly requestedBaseOid: string;
  readonly effectiveBaseOid: string;
  readonly headOid: string;
  readonly comparison: ComparisonMode;
  readonly headKind: "commit" | "working-tree";
  readonly gitVersion: string;
}

/** `change-report@1.0` schema version (ADR-028), hashed into analysisId. */
const REPORT_SCHEMA_VERSION = "1.0";

/**
 * Encode exclude patterns as one scalar hash part with internal length
 * prefixes, so pattern boundaries cannot collide under concatenation.
 */
function encodeExclude(exclude: readonly string[]): string {
  return exclude.map((pattern) => `${pattern.length}:${pattern}`).join("\u0001");
}

function sameCapture(left: ScanManifest, right: ScanManifest): boolean {
  if (left.files.length !== right.files.length) return false;
  const byPath = new Map(left.files.map((f) => [f.path, f.contentHash] as const));
  return right.files.every((f) => byPath.get(f.path) === f.contentHash);
}

interface Selection {
  readonly effectiveBaseOid: string;
  readonly mergeBase?: string;
}

async function selectBase(
  repo: GitRepository,
  requestedBaseOid: string,
  headOid: string,
  comparison: ComparisonMode,
): Promise<Selection> {
  if (comparison === "direct") {
    return { effectiveBaseOid: requestedBaseOid };
  }
  const bases = await repo.readMergeBases(requestedBaseOid, headOid);
  const effectiveBaseOid = selectEffectiveBase(requestedBaseOid, bases, comparison);
  return { effectiveBaseOid, mergeBase: effectiveBaseOid };
}

export async function runChangeAnalysis(
  options: RunChangeAnalysisOptions,
): Promise<RunChangeAnalysisResult> {
  const gitConfig = resolveGitConfig(options.gitConfig ?? {});
  const scanConfig = resolveScanConfig(options.scanConfig ?? {});
  const comparison: ComparisonMode = options.comparison ?? gitConfig.comparison;
  const isWorktree = options.head === "WORKING_TREE";

  const repo = await GitRepository.open(options.root, {
    gitConfig,
    ...(options.gitExecutable !== undefined
      ? { gitExecutable: options.gitExecutable }
      : {}),
  });

  const requestedBaseOid = await repo.resolveCommit(options.base);

  let headOid: string;
  let effectiveBaseOid: string;
  let mergeBase: string | undefined;
  let baseSnapshot: Snapshot;
  let headSnapshot: Snapshot;
  let changeSet: GitChangeSet;

  if (!isWorktree) {
    headOid = await repo.resolveCommit(options.head);
    const selection = await selectBase(repo, requestedBaseOid, headOid, comparison);
    effectiveBaseOid = selection.effectiveBaseOid;
    mergeBase = selection.mergeBase;
    baseSnapshot = await repo.buildCommitSnapshot(effectiveBaseOid, gitConfig);
    headSnapshot = await repo.buildCommitSnapshot(headOid, gitConfig);

    const retrieval = await repo.readRawDiffCommit(effectiveBaseOid, headOid, gitConfig, {
      retainSpans: true,
    });
    if (retrieval.bytes === undefined || retrieval.spans === undefined) {
      throw new Error("internal error: span-retaining retrieval returned no bytes/spans");
    }
    const feed = await readPatchFeed(
      repo.runner,
      retrieval.bytes,
      retrieval.records,
      retrieval.spans,
    );
    const sections = parsePatchSections(feed.patch, feed.fed, {
      maxHunks: gitConfig.maxHunks,
      maxHunkLines: gitConfig.maxHunkLines,
    });
    changeSet = assembleGitChangeSet({
      records: retrieval.records,
      sections,
      synthesized: feed.synthesized,
      baseSnapshotId: baseSnapshot.id,
      headSnapshotId: headSnapshot.id,
      comparison,
      ...(mergeBase !== undefined ? { mergeBase } : {}),
      maxGaps: scanConfig.maxGaps,
    });
  } else {
    // ADR-025 worktree flow: pin HEAD, capture, probe, re-validate, retry.
    const probeConfig = resolveGitConfig({ ...gitConfig, includeUntracked: true });
    let accepted: {
      pinnedOid: string;
      effectiveBaseOid: string;
      mergeBase: string | undefined;
      manifest: ScanManifest;
      probe: Awaited<ReturnType<GitRepository["readWorkingTreeChangeProbe"]>>;
    } | undefined;
    const maxAttempts = 1 + gitConfig.worktreeConsistencyRetries;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const pinnedOid = await repo.resolveCommit("HEAD");
      const selectionForProbe = await selectBase(repo, requestedBaseOid, pinnedOid, comparison);
      const manifest = await scanRepository(repo.root, scanConfig);
      await options.onWorktreeCaptureAttempt?.(attempt);
      const probe = await repo.readWorkingTreeChangeProbe(
        {
          comparisonMode: comparison,
          requestedBaseOid,
          effectiveBaseOid: selectionForProbe.effectiveBaseOid,
          mergeBaseOids:
            comparison === "merge-base" ? [selectionForProbe.effectiveBaseOid] : [],
        },
        pinnedOid,
        probeConfig,
      );
      const recaptured = await scanRepository(repo.root, scanConfig);
      const pinnedNow = await repo.resolveCommit("HEAD");
      if (pinnedNow === pinnedOid && sameCapture(manifest, recaptured)) {
        accepted = {
          pinnedOid,
          effectiveBaseOid: selectionForProbe.effectiveBaseOid,
          mergeBase: selectionForProbe.mergeBase,
          manifest,
          probe,
        };
        break;
      }
    }
    if (accepted === undefined) {
      throw new ChangeImpactError(
        "E_GIT_WORKTREE_CHANGED",
        "Worktree changed during capture after all retries.",
      );
    }
    headOid = accepted.pinnedOid;
    effectiveBaseOid = accepted.effectiveBaseOid;
    mergeBase = accepted.mergeBase;
    baseSnapshot = await repo.buildCommitSnapshot(effectiveBaseOid, gitConfig);

    // Worktree raw-diff records carry a zero OID for the worktree side
    // (no object exists for captured content). Normalize that side to the
    // captured content hash before commit-side coherence classification;
    // genuinely absent sides (mode also null) stay null.
    const manifestByPath = new Map(accepted.manifest.files.map((f) => [f.path, f] as const));
    const worktreeRecords: RawDiffRecord[] = [];
    for (const record of accepted.probe.rawDiff.records) {
      if (record.newOid !== null || record.newMode === null || record.kind === "delete") {
        worktreeRecords.push(record);
        continue;
      }
      const destDisplay =
        record.kind === "rename" || record.kind === "copy"
          ? record.newPath.display
          : record.path.display;
      const captured = manifestByPath.get(destDisplay);
      // Captured files get their real Git blob OID (sha1 of the blob
      // preimage over captured content), preserving same-OID semantics for
      // mode-only detection. Files outside analyzer scope (unsupported
      // extensions) are absent from the manifest; ask Git to hash the
      // worktree file (hash-object without -w) for the same identity.
      const oid =
        captured === undefined
          ? await repo.hashWorktreeFile(destDisplay, gitConfig)
          : (() => {
              const bytes = Buffer.from(captured.content, "utf8");
              return createHash("sha1")
                .update(`blob ${bytes.length}\0`, "utf8")
                .update(bytes)
                .digest("hex");
            })();
      worktreeRecords.push({ ...record, newOid: oid });
    }
    const { candidates, synthesized } = classifyRawRecords(worktreeRecords);
    const allSynthesized: SynthesizedChange[] = [...synthesized];
    const sections: PatchSection[] = [];
    for (const record of candidates) {
      let binary = false;
      let oversize = false;
      if (record.oldOid !== null) {
        try {
          const blob = await repo.readBlob(record.oldOid, gitConfig);
          binary = blob.includes(0);
        } catch (error) {
          if ((error as { code?: string }).code === "E_LIMIT_EXCEEDED") {
            oversize = true;
          } else {
            throw error;
          }
        }
      }
      const headPathDisplay =
        record.kind === "rename" || record.kind === "copy"
          ? record.newPath.display
          : record.path.display;
      const captured = manifestByPath.get(headPathDisplay);
      if (!oversize && captured !== undefined && captured.content.includes("\u0000")) {
        binary = true;
      }
      if (oversize) {
        allSynthesized.push({
          record,
          changeKind:
            record.kind === "add"
              ? "added"
              : record.kind === "delete"
                ? "deleted"
                : record.kind === "rename"
                  ? "renamed"
                  : record.kind === "copy"
                    ? "copied"
                    : "modified",
          gapDetail: "blob-size-exceeds-maxBlobBytes",
        });
        continue;
      }
      sections.push({ record, binary, hunks: [] });
    }

    const extraGaps: AnalysisGap[] = [];
    const untracked = accepted.probe.status.records.filter((r) => r.kind === "untracked");
    const assemblyRecords: RawDiffRecord[] = [...worktreeRecords];
    if (!gitConfig.includeUntracked) {
      if (untracked.length > 0) {
        extraGaps.push({
          code: "untracked-files-skipped",
          detail: "untracked-excluded",
          count: untracked.length,
        });
      }
    } else {
      for (const record of untracked) {
        const addRecord: RawDiffRecord = {
          kind: "add",
          status: "A",
          path: record.path,
          oldMode: null,
          newMode: "file",
          oldOid: null,
          newOid: null,
        };
        assemblyRecords.push(addRecord);
        allSynthesized.push({ record: addRecord, changeKind: "added", gapDetail: null });
      }
    }
    for (const record of accepted.probe.status.records) {
      if (record.xy === "AD") {
        extraGaps.push({
          code: "staged-add-deleted-in-worktree",
          detail: "staged-add-deleted-in-worktree",
          count: 1,
          filePath: record.path.display,
        });
      }
    }
    assemblyRecords.sort(compareRawDiffRecords);

    const knownPaths = new Map<string, RawPath>();
    const modesByDisplay = new Map<string, NonNullable<RawDiffRecord["newMode"]>>();
    for (const record of assemblyRecords) {
      const paths =
        record.kind === "rename" || record.kind === "copy"
          ? [record.oldPath, record.newPath]
          : [record.path];
      for (const p of paths) knownPaths.set(p.display, p);
      const mode = record.newMode ?? record.oldMode;
      if (mode !== null) {
        const dest =
          record.kind === "rename" || record.kind === "copy"
            ? record.newPath.display
            : record.path.display;
        modesByDisplay.set(dest, mode);
      }
    }
    for (const record of untracked) knownPaths.set(record.path.display, record.path);

    headSnapshot = await repo.buildWorktreeSnapshot(accepted.pinnedOid, gitConfig, accepted.manifest.files, {
      includeUntracked: gitConfig.includeUntracked,
      knownPaths,
      modesByDisplay,
    });

    const assembled = assembleGitChangeSet({
      records: assemblyRecords,
      sections,
      synthesized: allSynthesized,
      baseSnapshotId: baseSnapshot.id,
      headSnapshotId: headSnapshot.id,
      comparison,
      ...(mergeBase !== undefined ? { mergeBase } : {}),
      maxGaps: scanConfig.maxGaps,
    });
    const totalGaps = assembled.gaps.length + extraGaps.length;
    if (totalGaps > scanConfig.maxGaps) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Projected gap count ${totalGaps} exceeds maxGaps ${scanConfig.maxGaps}.`,
      );
    }
    changeSet = { ...assembled, gaps: [...assembled.gaps, ...extraGaps] };
  }

  const id = analysisId({
    baseSnapshotId: baseSnapshot.id,
    headSnapshotId: headSnapshot.id,
    gitConfigHash: gitConfigHash({
      comparison,
      renameThreshold: gitConfig.renameThreshold,
      copyThreshold: gitConfig.copyThreshold,
      detectCopies: gitConfig.detectCopies,
      exclude: encodeExclude(gitConfig.exclude),
    }),
    effectiveLimitsHash: effectiveLimitsHash({
      maxFileBytes: scanConfig.maxFileBytes,
      maxBlobBytes: gitConfig.maxBlobBytes,
      maxGaps: scanConfig.maxGaps,
      maxSymbolMatchesPerHunk: gitConfig.maxSymbolMatchesPerHunk,
      maxRenameCandidates: gitConfig.maxRenameCandidates,
    }),
    analyzerVersion: TOOL_VERSION,
    gitIntelVersion: GIT_INTEL_VERSION,
    gitVersion: repo.gitVersion,
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
  });

  return {
    changeSet,
    analysisId: id,
    baseSnapshot,
    headSnapshot,
    requestedBaseOid,
    effectiveBaseOid,
    headOid,
    comparison,
    headKind: isWorktree ? "working-tree" : "commit",
    gitVersion: repo.gitVersion,
  };
}
