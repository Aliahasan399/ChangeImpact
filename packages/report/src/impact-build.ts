/**
 * `impact-report@1.1` builder (ADR-008/009/031, M3-3 → P4-4): projects
 * engine impact traversal + test-intelligence + risk outputs (core types
 * only) into the strict discriminated report schema with deterministic
 * ordering. Top-level gaps merge the change-centric sources (change-set
 * gaps + symbol-mapping gaps + traversal gaps) exact-duplicate free.
 * Evidence merges impact-path rows, test-mapping rows, and caller-supplied
 * additional rows (e.g. risk fan-in edges) deduped by evidence id.
 */
import {
  ChangeImpactError,
  type AnalysisGap,
  type ComparisonMode,
  type EffectiveLimits,
  type CoverageResult,
  type Evidence,
  type GitChangeSet,
  type ImpactResult,
  type RiskAssessment,
  type Snapshot,
  type SymbolChange,
  type TestIntelligenceResult,
} from "@changeimpact/core";
import { TOOL_VERSION } from "./build.js";
import {
  mergeReportGaps,
  sanitizeReportDetail,
} from "./change-build.js";
import {
  ImpactReportSchema,
  type ImpactReportV10,
  type ImpactReportV11,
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
  /** Defaults to empty intelligence for legacy 1.0-era callers. */
  readonly testIntelligence?: TestIntelligenceResult;
  readonly riskAssessments?: readonly RiskAssessment[];
  readonly coverage?: CoverageResult;
  /** Extra evidence rows (e.g. risk fan-in edges) merged by evidence id. */
  readonly additionalEvidence?: readonly Evidence[];
}

const EMPTY_TEST_INTELLIGENCE: TestIntelligenceResult = {
  testFiles: [],
  recommendations: [],
  testGaps: [],
  evidence: [],
  gaps: [],
};

const NOT_PROVIDED_COVERAGE: CoverageResult = {
  status: "not-provided",
  files: [],
  symbols: [],
  gaps: [],
};

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serializeEvidenceRow(item: Evidence): string {
  return JSON.stringify([
    item.id, item.kind, item.filePath, item.edgeId, item.certainty,
    item.confidence, item.spanStart ?? null, item.spanEnd ?? null, item.specifier ?? null,
  ]);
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

export function buildImpactReport(input: ImpactReportBuildInput): ImpactReportV11 {
  const testIntelligence = input.testIntelligence ?? EMPTY_TEST_INTELLIGENCE;
  const riskAssessments = input.riskAssessments ?? [];
  const coverage = input.coverage ?? NOT_PROVIDED_COVERAGE;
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

  const evidenceById = new Map<string, Evidence>();
  for (const item of [
    ...input.impact.evidence,
    ...testIntelligence.evidence,
    ...(input.additionalEvidence ?? []),
  ]) {
    assertSafeReportPath(item.filePath);
    const existing = evidenceById.get(item.id);
    if (existing !== undefined) {
      if (serializeEvidenceRow(existing) !== serializeEvidenceRow(item)) {
        throw new ChangeImpactError(
          "E_REPO_INVALID",
          `Conflicting evidence rows for id ${item.id}.`,
        );
      }
      continue;
    }
    evidenceById.set(item.id, item);
  }
  const evidence = [...evidenceById.values()]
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
    testIntelligence.gaps,
    coverage.gaps,
  ]);

  for (const t of testIntelligence.testFiles) {
    assertSafeReportPath(t.path);
    if (t.rawPath !== undefined) assertSafeReportPath(t.rawPath.display);
  }
  for (const r of testIntelligence.recommendations) {
    assertSafeReportPath(r.targetPath);
    assertSafeReportPath(r.testPath);
  }
  for (const g of testIntelligence.testGaps) assertSafeReportPath(g.targetPath);
  for (const f of coverage.files) assertSafeReportPath(f.path);
  for (const s of coverage.symbols) assertSafeReportPath(s.path);

  const findingIds = new Set(findings.map((f) => f.id));
  const assertFindingRef = (findingId: string, what: string): void => {
    if (!findingIds.has(findingId)) {
      throw new ChangeImpactError("E_REPO_INVALID", `${what} references unknown finding ${findingId}.`);
    }
  };
  for (const r of testIntelligence.recommendations) assertFindingRef(r.findingId, "recommendation");
  for (const g of testIntelligence.testGaps) assertFindingRef(g.findingId, "test gap");
  const assessmentOwners = new Set<string>();
  for (const a of riskAssessments) {
    assertFindingRef(a.findingId, "risk assessment");
    if (assessmentOwners.has(a.findingId)) {
      throw new ChangeImpactError("E_REPO_INVALID", `Duplicate risk assessment for finding ${a.findingId}.`);
    }
    assessmentOwners.add(a.findingId);
  }

  const riskModelMode =
    riskAssessments.length === 0
      ? "none"
      : riskAssessments.every((a) => a.mode === "full")
        ? "full"
        : "reduced";

  const report: ImpactReportV11 = {
    schemaVersion: "1.1",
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
      recommendationCount: testIntelligence.recommendations.length,
      testGapCount: testIntelligence.testGaps.length,
      riskAssessmentCount: riskAssessments.length,
      riskModelVersion: riskAssessments[0]?.modelVersion ?? "risk-model/0.1",
      riskModelMode,
      coverageStatus: coverage.status,
    },
    findings,
    evidence,
    gaps,
    testInventory: [...testIntelligence.testFiles]
      .sort((a, b) => compareCodeUnits(a.path, b.path))
      .map((t) => ({
      fileId: t.fileId,
      path: t.path,
      ...(t.rawPath !== undefined ? { rawPath: t.rawPath } : {}),
      framework: t.framework,
      detectionReasons: [...t.detectionReasons],
      declarations: t.declarations.map((d) => sanitizeReportDetail(d)),
    })),
    recommendations: [...testIntelligence.recommendations]
      .sort(
        (a, b) =>
          compareCodeUnits(a.targetPath, b.targetPath) ||
          compareCodeUnits(a.targetType, b.targetType) ||
          a.tier - b.tier ||
          a.graphDistance - b.graphDistance ||
          compareCodeUnits(a.testPath, b.testPath) ||
          compareCodeUnits(a.id, b.id),
      )
      .map((r) => ({
      id: r.id,
      findingId: r.findingId,
      targetType: r.targetType,
      targetId: r.targetId,
      targetPath: r.targetPath,
      testFileId: r.testFileId,
      testPath: r.testPath,
      tier: r.tier,
      certainty: r.certainty,
      confidence: r.confidence,
      basis: r.basis,
      graphDistance: r.graphDistance,
      ...(r.cochangeCount !== undefined ? { cochangeCount: r.cochangeCount } : {}),
      ...(r.evidenceRefs !== undefined && r.evidenceRefs.length > 0
        ? { evidenceRefs: [...r.evidenceRefs] }
        : {}),
    })),
    testGaps: [...testIntelligence.testGaps]
      .sort(
        (a, b) =>
          compareCodeUnits(a.targetPath, b.targetPath) ||
          compareCodeUnits(a.targetType, b.targetType) ||
          compareCodeUnits(a.id, b.id),
      )
      .map((g) => ({
      id: g.id,
      findingId: g.findingId,
      targetType: g.targetType,
      targetId: g.targetId,
      targetPath: g.targetPath,
      reason: g.reason,
      coverageState: g.coverageState,
    })),
    coverage: {
      status: coverage.status,
      ...(coverage.format !== undefined ? { format: coverage.format } : {}),
      ...(coverage.artifactDigest !== undefined
        ? { artifactDigest: coverage.artifactDigest }
        : {}),
      files: [...coverage.files]
        .sort((a, b) => compareCodeUnits(a.path, b.path))
        .map((f) => ({
          path: f.path,
          format: f.format,
          stale: f.stale,
          fraction: f.fraction,
        })),
      symbols: [...coverage.symbols]
        .sort((a, b) => compareCodeUnits(a.symbolId, b.symbolId))
        .map((s) => ({
        symbolId: s.symbolId,
        path: s.path,
        fraction: s.fraction,
        state: s.state,
        provenance: s.provenance,
      })),
    },
    riskAssessments: [...riskAssessments]
      .sort((a, b) => compareCodeUnits(a.findingId, b.findingId))
      .map((a) => ({
      id: a.id,
      findingId: a.findingId,
      score: a.score,
      band: a.band,
      modelVersion: a.modelVersion,
      mode: a.mode,
      factors: a.factors.map((f) => ({
        id: f.id,
        rawValue: f.rawValue,
        normalized: f.normalized,
        weight: f.weight,
        contribution: f.contribution,
        evidenceIds: [...f.evidenceIds],
      })),
    })),
  };

  return ImpactReportSchema.parse(report) as ImpactReportV11;
}

export function stringifyImpactReport(report: ImpactReportV11 | ImpactReportV10): string {
  return stableStringify(report);
}
