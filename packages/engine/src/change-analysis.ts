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
 *
 * Virtual analysis (M2-6, ADR-023/027): both snapshots are also analyzed as
 * in-memory manifests — commit snapshots through `scanVirtualFiles` over
 * their tree blobs (no temporary files, no filesystem reads), the worktree
 * snapshot through the captured filesystem manifest. `mapChangedSymbols`
 * (M2-4) then derives deterministic symbol changes and mapping gaps over
 * the assembled change set. The `GitChangeSet` and `analysisId` semantics
 * are unchanged; artifacts/manifests/symbol changes are exposed additively
 * on the result. Symlink/submodule/unknown tree entries are not analyzable
 * sources and are excluded from virtual manifests (their change-level gaps
 * still come from T5 classification). Oversize blobs are never
 * materialized: entries above either size cap become scanner sentinels
 * that surface as `file-too-large` manifest gaps.
 */
import {
  analysisId,
  canonicalHash,
  effectiveLimitsHash,
  gitConfigHash,
  resolveGitConfig,
  resolveScanConfig,
  type AnalysisArtifacts,
  type AnalysisId,
  type AnalysisGap,
  type ComparisonMode,
  type CoverageResult,
  type EffectiveLimits,
  type GitChangeSet,
  type GitConfig,
  type GitConfigInput,
  type ImpactResult,
  type RawPath,
  type RiskAssessment,
  type ScanConfig,
  type ScanConfigInput,
  type Snapshot,
  type SymbolChange,
  type TestIntelligenceResult,
} from "@changeimpact/core";
import { ChangeImpactError, isChangeImpactError } from "@changeimpact/core";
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
import { analyzeManifest } from "@changeimpact/analyzer-ts";
import {
  scanRepository,
  scanVirtualFiles,
  type VirtualFileInput,
} from "@changeimpact/repo-intel";
import { mapChangedSymbols } from "./symbol-mapping.js";
import {
  collectEntryPointPaths,
  computeImpact,
  type ImpactOptions,
} from "./impact.js";
import {
  computeTestIntelligence,
  type TestIntelligenceOptions,
} from "./test-intelligence.js";
import {
  NOT_PROVIDED_COVERAGE,
  parseCoverage,
  type CoverageInput,
} from "./coverage.js";
import { computeRiskAssessments, RISK_MODEL_VERSION } from "./risk.js";
import { TOOL_VERSION } from "@changeimpact/report";

/** Observable analysis stages, in emission order (ADR-033 R-A). */
export const ANALYSIS_STAGES = [
  "resolving",
  "diffing",
  "scanning",
  "analyzing",
  "mapping",
  "impact",
  "tests",
  "risk",
  "reporting",
] as const;
export type AnalysisStage = (typeof ANALYSIS_STAGES)[number];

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
  /**
   * Stage observer (ADR-033 R-A): invoked at real internal boundaries in
   * ANALYSIS_STAGES order; awaited, so async observers (e.g. SSE persist)
   * complete before work continues. Observational only — throwing hooks
   * fail the analysis with that error. No output effect.
   */
  readonly onStage?: (stage: AnalysisStage) => void | Promise<void>;
  /** Phase 3 impact traversal bounds (entry points are derived from the head manifest). */
  readonly impactOptions?: ImpactOptions;
  /** Phase 4 history window + recommendation bounds (ADR-031). */
  readonly testIntelligenceOptions?: TestIntelligenceOptions & {
    readonly maxCommits?: number;
  };
  /** Optional supplied coverage artifact (never generated by running tests). */
  readonly coverage?: CoverageInput;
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
  /** M2-6 virtual-analysis manifests (commit: `scanVirtualFiles`; worktree head: captured scan). */
  readonly baseManifest: ScanManifest;
  readonly headManifest: ScanManifest;
  /** Analyzer artifacts for both snapshots (Phase 1 graph model, unmutated). */
  readonly baseArtifacts: AnalysisArtifacts;
  readonly headArtifacts: AnalysisArtifacts;
  /** M2-4 changed-symbol mapping over `changeSet` (deterministic order). */
  readonly symbolChanges: SymbolChange[];
  /** Mapping-derived gaps (ambiguity, unstable matches, unmapped ranges). */
  readonly symbolMappingGaps: AnalysisGap[];
  /** Content-affecting effective limits hashed into `analysisId` (ADR-025/028). */
  readonly effectiveLimits: EffectiveLimits;
  /** Phase 3 reverse-impact traversal over the head graph from changed seeds. */
  readonly impact: ImpactResult;
  /** Phase 4 test discovery, mappings, and test gaps over eligible findings. */
  readonly testIntelligence: TestIntelligenceResult;
  /** Normalized supplied-coverage observations (`not-provided` when absent). */
  readonly coverage: CoverageResult;
  /** Provisional per-finding risk assessments (`risk-model/0.1`, ADR-031). */
  readonly riskAssessments: RiskAssessment[];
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

const EMPTY_CONTENT: Uint8Array = new Uint8Array(0);

/**
 * Build a virtual scan manifest for a commit snapshot (M2-6): regular-file
 * tree entries are read as blobs under the same caps as filesystem
 * scanning. Entries above `maxFileBytes` or `maxBlobBytes` are passed as
 * declared-size sentinels (never materialized) so the scanner reports
 * `file-too-large` deterministically. Non-regular entries (symlink,
 * submodule, unknown) are excluded — they are not analyzable sources.
 */
async function virtualManifestForCommitSnapshot(
  repo: GitRepository,
  snapshot: Snapshot,
  gitConfig: GitConfig,
  scanConfig: ScanConfig,
): Promise<ScanManifest> {
  const inputs: VirtualFileInput[] = [];
  const readable: { readonly oid: string; readonly size: number; readonly pathIndex: number }[] = [];
  for (const entry of snapshot.tree) {
    if (entry.mode !== "file" && entry.mode !== "executable") {
      continue;
    }
    const sentinelSize = Math.max(entry.size, scanConfig.maxFileBytes + 1);
    if (entry.size > scanConfig.maxFileBytes || entry.size > gitConfig.maxBlobBytes) {
      inputs.push({ rawPath: entry.path, content: EMPTY_CONTENT, declaredSize: sentinelSize });
      continue;
    }
    readable.push({
      oid: entry.blobOid ?? entry.objectRef,
      size: entry.size,
      pathIndex: inputs.length,
    });
    inputs.push({ rawPath: entry.path, content: EMPTY_CONTENT });
  }
  // Batched content retrieval (M3-4): one streamed `cat-file --batch`
  // process per chunk instead of a Git spawn per blob. Sizes were
  // pre-checked against both caps above; the batch verifies exact sizes.
  if (readable.length > 0) {
    const contents = await repo.readBlobContents(
      readable.map(({ oid, size }) => ({ oid, size })),
      gitConfig,
    );
    for (const { oid, pathIndex } of readable) {
      const content = contents.get(oid);
      if (content === undefined) {
        throw new Error(`internal error: batch read missing blob ${oid}`);
      }
      inputs[pathIndex] = { rawPath: (inputs[pathIndex] as VirtualFileInput).rawPath, content };
    }
  }
  const manifest = scanVirtualFiles(inputs, scanConfig);
  // Re-anchor at the repository root before analysis: with the synthetic
  // "/" root, TypeScript `paths`-alias candidates normalize against a
  // different root than the manifest file keys and fail to resolve
  // (filesystem scans of the same tree resolve them). The analyzer host
  // is manifest-allowlisted regardless of the anchor, so no live
  // filesystem reads are introduced.
  return {
    root: repo.root,
    files: manifest.files,
    gaps: manifest.gaps,
    scannerVersion: manifest.scannerVersion,
  };
}

function contentsByPath(manifest: ScanManifest): Map<string, string> {
  return new Map(manifest.files.map((f) => [f.path, f.content] as const));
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

  await options.onStage?.("resolving");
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
  let baseManifest: ScanManifest;
  let headManifest: ScanManifest;
  let baseArtifacts: AnalysisArtifacts;
  let headArtifacts: AnalysisArtifacts;

  if (!isWorktree) {
    headOid = await repo.resolveCommit(options.head);
    const selection = await selectBase(repo, requestedBaseOid, headOid, comparison);
    effectiveBaseOid = selection.effectiveBaseOid;
    mergeBase = selection.mergeBase;
    baseSnapshot = await repo.buildCommitSnapshot(effectiveBaseOid, gitConfig);
    headSnapshot = await repo.buildCommitSnapshot(headOid, gitConfig);

    await options.onStage?.("diffing");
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

    // M2-6 virtual analysis of both commit snapshots (ADR-023).
    await options.onStage?.("scanning");
    baseManifest = await virtualManifestForCommitSnapshot(repo, baseSnapshot, gitConfig, scanConfig);
    headManifest = await virtualManifestForCommitSnapshot(repo, headSnapshot, gitConfig, scanConfig);
    await options.onStage?.("analyzing");
    baseArtifacts = await analyzeManifest(baseManifest);
    headArtifacts = await analyzeManifest(headManifest);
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
    await options.onStage?.("diffing");
    await options.onStage?.("scanning");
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

    // M2-6: base is a commit snapshot (virtual scan); head is the captured
    // worktree manifest from the accepted capture attempt.
    baseManifest = await virtualManifestForCommitSnapshot(repo, baseSnapshot, gitConfig, scanConfig);
    headManifest = accepted.manifest;
    await options.onStage?.("analyzing");
    baseArtifacts = await analyzeManifest(baseManifest);
    headArtifacts = await analyzeManifest(headManifest);
  }

  // M2-4/M2-6 changed-symbol mapping over the assembled change set.
  // Contents enable comment-only proof; worktree files carry no hunks in
  // this milestone, so their symbol changes are empty by construction.
  await options.onStage?.("mapping");
  const mapping = mapChangedSymbols(baseArtifacts, headArtifacts, changeSet, {
    maxSymbolMatchesPerHunk: gitConfig.maxSymbolMatchesPerHunk,
    baseContents: contentsByPath(baseManifest),
    headContents: contentsByPath(headManifest),
  });
  // `maxGaps` is content-affecting (ADR-025): mapping-derived gaps beyond
  // the cap fail typed instead of silently overflowing the gap budget that
  // assembly already enforces for change-set gaps.
  if (mapping.gaps.length > scanConfig.maxGaps) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Symbol-mapping gap count ${mapping.gaps.length} exceeds maxGaps ${scanConfig.maxGaps}.`,
    );
  }

  // Phase 3 impact traversal over the head graph (M3-1/M3-2): seeds are the
  // changed head symbols/files; package entry points come from the head
  // manifest. Traversal truncation is reported as gaps, never a failure.
  await options.onStage?.("impact");
  const entryPointPaths = collectEntryPointPaths(headManifest);
  const computedImpact = computeImpact(headArtifacts, changeSet, mapping.symbolChanges, {
    ...options.impactOptions,
    entryPointPaths: new Set([
      ...entryPointPaths,
      ...(options.impactOptions?.entryPointPaths ?? []),
    ]),
  });
  // ADR-034 R-C: manifest scope gaps (include/exclude drops) are not
  // carried in analyzer artifacts; merge them here so reduced scope is
  // explicit in the report and forces partial.
  const scopeGaps = [...baseManifest.gaps, ...headManifest.gaps].filter(
    (gap) => gap.code === "scope-excluded",
  );
  const impact =
    scopeGaps.length > 0
      ? {
          ...computedImpact,
          gaps: [
            ...computedImpact.gaps,
            {
              code: "scope-excluded" as const,
              detail:
                scopeGaps[0]?.detail ??
                "Files or directories were dropped by include/exclude scope patterns; analysis scope is reduced.",
              count: scopeGaps.reduce((sum, gap) => sum + gap.count, 0),
            },
          ],
          stats: { ...computedImpact.stats, partial: true },
        }
      : computedImpact;

  // Phase 4 test intelligence (P4-1): bounded history from the pinned head
  // OID plus discovery/mapping over eligible findings. Typed history
  // failures degrade to the explicit history-unavailable gap (Tier 1/2
  // continue); non-typed errors propagate. No eligible findings → no fetch.
  await options.onStage?.("tests");
  const hasEligibleFindings = impact.findings.some(
    (f) =>
      (f.certainty === "confirmed" || f.certainty === "probable") &&
      f.classification !== "test-only" &&
      f.classification !== "unknown",
  );
  let history: Awaited<ReturnType<GitRepository["readCommitHistory"]>> | undefined;
  let historyAvailability: "available" | "shallow" | "unavailable" | "not-fetched" =
    "not-fetched";
  const maxCommits = options.testIntelligenceOptions?.maxCommits ?? 200;
  if (hasEligibleFindings) {
    try {
      history = await repo.readCommitHistory(headOid, gitConfig, maxCommits);
      historyAvailability = history.shallow ? "shallow" : "available";
    } catch (error) {
      // Caller config errors (E_USAGE) stay loud; history transport/state
      // failures degrade to the explicit history-unavailable gap.
      if (!isChangeImpactError(error) || error.code === "E_USAGE") throw error;
      history = undefined;
      historyAvailability = "unavailable";
    }
  }

  // Phase 4 coverage (P4-2): parse the supplied artifact against the head
  // snapshot. Typed failures propagate atomically (never a partial report).
  const coverage: CoverageResult =
    options.coverage !== undefined
      ? parseCoverage(options.coverage, headManifest, headArtifacts)
      : NOT_PROVIDED_COVERAGE;

  const testIntelligence = computeTestIntelligence({
    artifacts: headArtifacts,
    manifest: headManifest,
    snapshot: headSnapshot,
    findings: impact.findings,
    history,
    coverage,
    ...(options.testIntelligenceOptions !== undefined
      ? { options: options.testIntelligenceOptions }
      : {}),
  });

  // Phase 4 risk (P4-3): one provisional assessment per eligible finding.
  await options.onStage?.("risk");
  const riskAssessments = computeRiskAssessments({
    baseArtifacts,
    headArtifacts,
    changeSet,
    symbolChanges: mapping.symbolChanges,
    findings: impact.findings,
    testIntelligence,
    coverage,
    history,
    ...(options.impactOptions?.maxTraversalNodes !== undefined
      ? { options: { maxTraversalNodes: options.impactOptions.maxTraversalNodes } }
      : {}),
  });

  // Phase 4 inputs digest (ADR-031 R4/R11): content-affecting Phase 4
  // inputs are hashed into analysisId (v3); hard-failure caps are excluded.
  const phase4Digest = canonicalHash("changeimpact.phase4.v1", [
    coverage.artifactDigest ?? "none",
    coverage.format ?? "none",
    hasEligibleFindings ? maxCommits : "n/a",
    historyAvailability,
    options.testIntelligenceOptions?.maxRecommendationsPerFinding ?? 20,
    RISK_MODEL_VERSION,
    options.impactOptions?.maxTraversalNodes ?? 50_000,
  ]);

  const effectiveLimits: EffectiveLimits = {
    maxFileBytes: scanConfig.maxFileBytes,
    maxBlobBytes: gitConfig.maxBlobBytes,
    maxGaps: scanConfig.maxGaps,
    maxSymbolMatchesPerHunk: gitConfig.maxSymbolMatchesPerHunk,
    maxRenameCandidates: gitConfig.maxRenameCandidates,
  };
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
    effectiveLimitsHash: effectiveLimitsHash({ ...effectiveLimits }),
    analyzerVersion: TOOL_VERSION,
    gitIntelVersion: GIT_INTEL_VERSION,
    gitVersion: repo.gitVersion,
    reportSchemaVersion: REPORT_SCHEMA_VERSION,
    phase4Digest,
  });

  await options.onStage?.("reporting");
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
    baseManifest,
    headManifest,
    baseArtifacts,
    headArtifacts,
    symbolChanges: mapping.symbolChanges,
    symbolMappingGaps: mapping.gaps,
    effectiveLimits,
    impact,
    testIntelligence,
    coverage,
    riskAssessments,
  };
}
