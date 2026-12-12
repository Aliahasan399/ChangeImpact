/**
 * `impact-report@1.0` builder (ADR-008/009, M3-3): projects engine impact
 * traversal outputs (core types only) into the strict report schema with
 * deterministic ordering. Top-level gaps merge the change-centric sources
 * (change-set gaps + symbol-mapping gaps + traversal gaps) exact-duplicate
 * free. No risk/test/AI fields exist at this phase; schema is strict.
 */
import {
  ChangeImpactError,
  type AnalysisGap,
  type ComparisonMode,
  type EffectiveLimits,
  type GitChangeSet,
  type ImpactResult,
  type Snapshot,
  type SymbolChange,
} from "@changeimpact/core";
import { TOOL_VERSION } from "./build.js";
import {
  mergeReportGaps,
  sanitizeReportDetail,
} from "./change-build.js";
import {
  ImpactReportSchema,
  type ImpactReport,
} from "./impact-schema.js";
import { stableStringify } from "./stable-json.js";

export interface ImpactReportBuildInput {
  readonly analysisId: string;
  readonly baseSnapshot: Snapshot;
  readonly headSnapshot: Snapshot;
  readonly effectiveBaseOid: string;
  readonly headOid: string;
  readonly gitVersion: string;
  readonly comparison: ComparisonMode;
  readonly effectiveLimits: EffectiveLimits;
  readonly changeSet: GitChangeSet;
  readonly symbolChanges: readonly SymbolChange[];
  readonly symbolMappingGaps?: readonly AnalysisGap[];
  readonly impact: ImpactResult;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Report paths are manifest-relative display paths; never absolute/escaping. */
function assertSafeReportPath(reportPath: string): void {
  if (
    reportPath.startsWith("/") ||
    /^[A-Za-z]:/u.test(reportPath) ||
    reportPath.split("/").includes("..")
  ) {
    throw new ChangeImpactError(
      "E_PATH_ESCAPE",
      `Impact report path escapes the repository: ${reportPath}`,
    );
  }
}

export function buildImpactReport(input: ImpactReportBuildInput): ImpactReport {
  if (input.baseSnapshot.repositoryId !== input.headSnapshot.repositoryId) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Base and head snapshots belong to different repositories.",
    );
  }
  if (
    input.changeSet.baseSnapshotId !== input.baseSnapshot.id ||
    input.changeSet.headSnapshotId !== input.headSnapshot.id
  ) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Change set snapshot IDs do not match the supplied snapshots.",
    );
  }

  for (const finding of input.impact.findings) assertSafeReportPath(finding.targetPath);
  for (const item of input.impact.evidence) assertSafeReportPath(item.filePath);

  const findings = [...input.impact.findings]
    .sort(
      (a, b) =>
        compareCodeUnits(a.targetPath, b.targetPath) ||
        compareCodeUnits(a.targetType, b.targetType) ||
        compareCodeUnits(a.targetId, b.targetId) ||
        compareCodeUnits(a.classification, b.classification),
    )
    .map((finding) => ({
      id: finding.id,
      targetType: finding.targetType,
      targetId: finding.targetId,
      targetPath: finding.targetPath,
      classification: finding.classification,
      depth: finding.depth,
      certainty: finding.certainty,
      confidence: finding.confidence,
      seedId: finding.seedId,
      evidencePath: [...finding.evidencePath],
      evidenceRefs: [...finding.evidenceRefs],
    }));

  const evidence = [...input.impact.evidence]
    .sort((a, b) => compareCodeUnits(a.id, b.id))
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      filePath: item.filePath,
      edgeId: item.edgeId,
      certainty: item.certainty,
      confidence: item.confidence,
      ...(item.spanStart !== undefined ? { spanStart: item.spanStart } : {}),
      ...(item.spanEnd !== undefined ? { spanEnd: item.spanEnd } : {}),
      ...(item.specifier !== undefined && item.specifier.length > 0
        ? { specifier: sanitizeReportDetail(item.specifier) }
        : {}),
    }));

  const gaps = mergeReportGaps([
    input.changeSet.gaps,
    input.symbolMappingGaps ?? [],
    input.impact.gaps,
  ]);

  const report: ImpactReport = {
    schemaVersion: "1.0",
    tool: {
      name: "changeimpact",
      version: TOOL_VERSION,
      phase: "impact-analysis",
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
      fileChangeCount: input.changeSet.files.length,
      symbolChangeCount: input.symbolChanges.length,
      findingCount: findings.length,
      evidenceCount: evidence.length,
      gapCount: gaps.length,
      seedCount: input.impact.stats.seedCount,
      visitedNodes: input.impact.stats.visitedNodes,
      partial: input.impact.stats.partial,
      effectiveLimits: { ...input.effectiveLimits },
    },
    findings,
    evidence,
    gaps,
  };

  return ImpactReportSchema.parse(report);
}

export function stringifyImpactReport(report: ImpactReport): string {
  return stableStringify(report);
}
