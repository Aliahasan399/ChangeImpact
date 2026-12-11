/**
 * Stage 4 engine composition (ADR-023/025/030): `runChangeAnalysis()` is the
 * single application-level workflow for commit-to-commit change analysis.
 * It orchestrates existing Git Intelligence capabilities — repository open
 * and snapshot identity, effective-base selection, span-retaining raw diff,
 * bounded patch feed, patch grammar parsing, and change assembly — and
 * composes the ADR-025 `analysisId`. It performs no Git execution itself:
 * every Git process goes through `@changeimpact/git-intel`.
 *
 * Failure atomicity: any stage failure propagates its typed error and no
 * partial result is returned. Expected incompleteness is data, modeled as
 * gaps on the assembled changeset.
 */
import {
  analysisId,
  effectiveLimitsHash,
  gitConfigHash,
  resolveGitConfig,
  resolveScanConfig,
  type AnalysisId,
  type ComparisonMode,
  type GitChangeSet,
  type GitConfigInput,
  type ScanConfigInput,
  type Snapshot,
} from "@changeimpact/core";
import {
  assembleGitChangeSet,
  GitRepository,
  parsePatchSections,
  readPatchFeed,
  selectEffectiveBase,
  GIT_INTEL_VERSION,
} from "@changeimpact/git-intel";
import { TOOL_VERSION } from "@changeimpact/report";

export interface RunChangeAnalysisOptions {
  /** Repository root (or a directory inside it). */
  readonly root: string;
  /** Base ref/OID as accepted by `GitRepository.resolveCommit`. */
  readonly base: string;
  /** Head ref/OID (commit-to-commit only; worktree heads belong to Stage 5). */
  readonly head: string;
  /** Defaults to `gitConfig.comparison` (`merge-base`). */
  readonly comparison?: ComparisonMode;
  readonly gitConfig?: GitConfigInput;
  readonly scanConfig?: ScanConfigInput;
  /** Explicit Git executable (canonicalized by git-intel resolution). */
  readonly gitExecutable?: string;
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

export async function runChangeAnalysis(
  options: RunChangeAnalysisOptions,
): Promise<RunChangeAnalysisResult> {
  const gitConfig = resolveGitConfig(options.gitConfig ?? {});
  const scanConfig = resolveScanConfig(options.scanConfig ?? {});
  const comparison: ComparisonMode = options.comparison ?? gitConfig.comparison;

  const repo = await GitRepository.open(options.root, {
    gitConfig,
    ...(options.gitExecutable !== undefined
      ? { gitExecutable: options.gitExecutable }
      : {}),
  });

  const requestedBaseOid = await repo.resolveCommit(options.base);
  const headOid = await repo.resolveCommit(options.head);

  let effectiveBaseOid = requestedBaseOid;
  let mergeBase: string | undefined;
  if (comparison === "merge-base") {
    const bases = await repo.readMergeBases(requestedBaseOid, headOid);
    effectiveBaseOid = selectEffectiveBase(requestedBaseOid, bases, comparison);
    mergeBase = effectiveBaseOid;
  }

  const baseSnapshot = await repo.buildCommitSnapshot(effectiveBaseOid, gitConfig);
  const headSnapshot = await repo.buildCommitSnapshot(headOid, gitConfig);

  const retrieval = await repo.readRawDiffCommit(effectiveBaseOid, headOid, gitConfig, {
    retainSpans: true,
  });
  if (retrieval.bytes === undefined || retrieval.spans === undefined) {
    throw new Error("internal error: span-retaining retrieval returned no bytes/spans");
  }

  const feed = await readPatchFeed(repo.runner, retrieval.bytes, retrieval.records, retrieval.spans);
  const sections = parsePatchSections(feed.patch, feed.fed, {
    maxHunks: gitConfig.maxHunks,
    maxHunkLines: gitConfig.maxHunkLines,
  });
  const changeSet = assembleGitChangeSet({
    records: retrieval.records,
    sections,
    synthesized: feed.synthesized,
    baseSnapshotId: baseSnapshot.id,
    headSnapshotId: headSnapshot.id,
    comparison,
    ...(mergeBase !== undefined ? { mergeBase } : {}),
    maxGaps: scanConfig.maxGaps,
  });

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
    gitVersion: repo.gitVersion,
  };
}
