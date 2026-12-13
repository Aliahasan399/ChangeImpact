/**
 * Per-finding risk model `risk-model/0.1` (ADR-011/031, P4-3).
 *
 * One assessment per eligible finding (scored pass, non-test-only,
 * non-unknown). Factors (fixed order): changeSeverity (seed-anchored,
 * matrix below), fanIn / transitiveReach (target-anchored, clamped
 * log-normalized with fixed caps 50 / 500), testGap (target-anchored:
 * strong Tier 1 = 0, weak evidence = 0.5, none = 1), publicSurface
 * (target classification), historicalChurn (target path commit count in
 * the bounded window, cap 20; omitted → reduced model). Weights are
 * ADR-011 provisional (0.28/0.22/0.18/0.17/0.10/0.05), proportionally
 * renormalized when a factor is omitted. Impact confidence is never
 * multiplied in. Scores are provisional explainability aids — not
 * failure probabilities.
 *
 * Reach uses one aggregate edge-examination budget allocated in
 * canonical target order (sorted distinct target ids), memoized per
 * target; partial computations are never cached as complete. Fan-in
 * evidence ids reference head-graph edges (report builders resolve them
 * against the head graph); severity/textGap evidence reference change,
 * recommendation, and path evidence ids.
 */
import {
  ChangeImpactError,
  evidenceId,
  riskAssessmentId,
  type AnalysisArtifacts,
  type CommitHistory,
  type CoverageResult,
  type GitChangeSet,
  type ImpactFinding,
  type RiskAssessment,
  type RiskBand,
  type RiskFactorAssessment,
  type RiskFactorId,
  type SymbolChange,
  type SymbolNode,
  type TestIntelligenceResult,
} from "@changeimpact/core";
import { computePathChurn } from "./test-intelligence.js";

export const RISK_MODEL_VERSION = "risk-model/0.1";

const FACTOR_ORDER: readonly RiskFactorId[] = [
  "changeSeverity",
  "fanIn",
  "transitiveReach",
  "testGap",
  "publicSurface",
  "historicalChurn",
];

const BASE_WEIGHTS: Record<RiskFactorId, number> = {
  changeSeverity: 0.28,
  fanIn: 0.22,
  transitiveReach: 0.18,
  testGap: 0.17,
  publicSurface: 0.1,
  historicalChurn: 0.05,
};

const FAN_IN_CAP = 50;
const REACH_CAP = 500;
const CHURN_CAP = 20;
const MAX_FACTOR_EVIDENCE = 20;

function logNormalized(raw: number, cap: number): number {
  const clamped = Math.min(Math.max(raw, 0), cap);
  const value = Math.log1p(clamped) / Math.log1p(cap);
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function bandFor(score: number): RiskBand {
  if (score >= 75) return "critical";
  if (score >= 50) return "high";
  if (score >= 25) return "medium";
  return "low";
}

function isPublic(symbol: SymbolNode | undefined): boolean {
  return symbol !== undefined && (symbol.exported || symbol.defaultExport);
}

/** §11.1 severity matrix (ADR-031 R5/R11) for one symbol change. */
export function severityForSymbolChange(
  change: SymbolChange,
  baseSymbol: SymbolNode | undefined,
  headSymbol: SymbolNode | undefined,
): number {
  const basePublic = isPublic(baseSymbol);
  const headPublic = isPublic(headSymbol);
  switch (change.kind) {
    case "symbol-deleted":
      return basePublic ? 1.0 : 0.6;
    case "signature-changed":
      return headPublic ? 0.9 : 0.6;
    case "export-changed": {
      if (basePublic && !headPublic) return 0.85;
      if (!basePublic && headPublic) return 0.5;
      // exported unchanged: defaultExport-only toggle direction applies.
      const gainedDefault =
        (headSymbol?.defaultExport ?? false) && !(baseSymbol?.defaultExport ?? false);
      const lostDefault =
        !(headSymbol?.defaultExport ?? false) && (baseSymbol?.defaultExport ?? false);
      if (gainedDefault) return 0.5;
      if (lostDefault) return 0.85;
      // No public-surface change at all (defensive; mapping never emits
      // export-changed without a flag change).
      return 0.3;
    }
    case "body-changed":
      return headPublic ? 0.5 : 0.3;
    case "comment-only":
      return 0.05;
    case "symbol-added":
      return headPublic ? 0.25 : 0.1;
    case "file-level":
      return 0.3;
  }
}

interface SeverityContext {
  readonly headSymbolById: ReadonlyMap<string, SymbolNode>;
  readonly baseSymbolById: ReadonlyMap<string, SymbolNode>;
  readonly headFileById: ReadonlyMap<string, { readonly id: string; readonly path: string }>;
  readonly fileChangeByHeadPath: ReadonlyMap<string, GitChangeSet["files"][number]>;
  readonly changesByNewSymbol: ReadonlyMap<string, readonly SymbolChange[]>;
  readonly changesByPath: ReadonlyMap<string, readonly SymbolChange[]>;
}

interface SeverityResult {
  readonly value: number;
  readonly evidenceIds: string[];
}

function severityForFinding(finding: ImpactFinding, ctx: SeverityContext): SeverityResult {
  if (finding.seedId.startsWith("symbol:")) {
    const matching = ctx.changesByNewSymbol.get(finding.seedId) ?? [];
    let best = 0.3;
    const evidenceIds: string[] = [];
    for (const change of matching) {
      const value = severityForSymbolChange(
        change,
        change.oldSymbolId !== undefined ? ctx.baseSymbolById.get(change.oldSymbolId) : undefined,
        ctx.headSymbolById.get(finding.seedId),
      );
      if (evidenceIds.length === 0 || value > best) best = value;
      evidenceIds.push(change.id);
    }
    evidenceIds.sort();
    return { value: best, evidenceIds: evidenceIds.slice(0, MAX_FACTOR_EVIDENCE) };
  }

  // File seed: max severity over symbol changes in that file, else the
  // file-kind fallback (R11 precedence: matrix incl. file-level wins).
  const headFile = ctx.headFileById.get(finding.seedId);
  const fileChange =
    headFile !== undefined ? ctx.fileChangeByHeadPath.get(headFile.path) : undefined;
  const inFile = headFile !== undefined ? (ctx.changesByPath.get(headFile.path) ?? []) : [];
  if (inFile.length > 0) {
    let best = 0;
    const evidenceIds: string[] = [];
    for (const change of inFile) {
      const value = severityForSymbolChange(
        change,
        change.oldSymbolId !== undefined ? ctx.baseSymbolById.get(change.oldSymbolId) : undefined,
        change.newSymbolId !== undefined ? ctx.headSymbolById.get(change.newSymbolId) : undefined,
      );
      if (value > best) best = value;
      evidenceIds.push(change.id);
    }
    evidenceIds.sort();
    return { value: best, evidenceIds: evidenceIds.slice(0, MAX_FACTOR_EVIDENCE) };
  }
  const fallback = fileChange?.kind === "added" ? 0.25 : 0.3;
  return {
    value: fallback,
    evidenceIds: fileChange !== undefined ? [fileChange.id] : [],
  };
}

export interface RiskOptions {
  /** Aggregate reach edge-examination budget (default 50,000). */
  readonly maxTraversalNodes?: number;
}

interface Neighbor {
  readonly fromId: string;
  readonly edgeId: string;
}

/**
 * Compute one assessment per eligible finding. Findings keep engine
 * order; assessments are deterministic for identical inputs regardless
 * of edge/findings permutation (reach budget allocates in sorted
 * target order).
 */
export function computeRiskAssessments(input: {
  readonly baseArtifacts: AnalysisArtifacts;
  readonly headArtifacts: AnalysisArtifacts;
  readonly changeSet: GitChangeSet;
  readonly symbolChanges: readonly SymbolChange[];
  readonly findings: readonly ImpactFinding[];
  readonly testIntelligence: TestIntelligenceResult;
  readonly coverage: CoverageResult;
  readonly history?: CommitHistory | undefined;
  readonly options?: RiskOptions;
}): RiskAssessment[] {
  const budget = input.options?.maxTraversalNodes ?? 50_000;
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid risk traversal budget.");
  }
  const { headArtifacts } = input;

  // Dedupe findings by id (first wins) — assessment ids key on findingId.
  const seenFindingIds = new Set<string>();
  const eligible = input.findings.filter((f) => {
    if (seenFindingIds.has(f.id)) return false;
    seenFindingIds.add(f.id);
    return (
      (f.certainty === "confirmed" || f.certainty === "probable") &&
      f.classification !== "test-only" &&
      f.classification !== "unknown"
    );
  });
  if (eligible.length === 0) return [];

  // Hoisted indexes (built once).
  const headSymbolById = new Map(headArtifacts.symbols.map((s) => [s.id, s] as const));
  const baseSymbolById = new Map(input.baseArtifacts.symbols.map((s) => [s.id, s] as const));
  const headFileById = new Map(headArtifacts.files.map((f) => [f.id, f] as const));
  const fileChangeByHeadPath = new Map<string, GitChangeSet["files"][number]>();
  for (const fc of input.changeSet.files) {
    if (fc.newPath !== undefined && !fileChangeByHeadPath.has(fc.newPath.display)) {
      fileChangeByHeadPath.set(fc.newPath.display, fc);
    }
  }
  const changesByNewSymbol = new Map<string, SymbolChange[]>();
  const changesByPath = new Map<string, SymbolChange[]>();
  for (const change of input.symbolChanges) {
    if (change.newSymbolId !== undefined) {
      const list = changesByNewSymbol.get(change.newSymbolId) ?? [];
      list.push(change);
      changesByNewSymbol.set(change.newSymbolId, list);
    }
    const byPath = changesByPath.get(change.targetPath.display) ?? [];
    byPath.push(change);
    changesByPath.set(change.targetPath.display, byPath);
  }
  const ctx: SeverityContext = {
    headSymbolById,
    baseSymbolById,
    headFileById,
    fileChangeByHeadPath,
    changesByNewSymbol,
    changesByPath,
  };

  const recsByFinding = new Map<string, TestIntelligenceResult["recommendations"]>();
  for (const rec of input.testIntelligence.recommendations) {
    const list = recsByFinding.get(rec.findingId) ?? [];
    list.push(rec);
    recsByFinding.set(rec.findingId, list);
  }
  const coverageSymbolById = new Map(input.coverage.symbols.map((s) => [s.symbolId, s] as const));
  const coverageFileByPath = new Map(input.coverage.files.map((f) => [f.path, f] as const));

  // Scored reverse adjacency (certainty-defined, matching impact §8),
  // deduped by dependent node keeping the smallest edge id per pair.
  const knownNodes = new Set<string>([
    ...headArtifacts.files.map((f) => f.id),
    ...headArtifacts.symbols.map((s) => s.id),
  ]);
  const reverse = new Map<string, Neighbor[]>();
  const sortedEdges = [...headArtifacts.edges].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const seenPairs = new Set<string>();
  for (const edge of sortedEdges) {
    if (edge.certainty !== "confirmed" && edge.certainty !== "probable") continue;
    if (!knownNodes.has(edge.fromId) || !knownNodes.has(edge.toId)) continue;
    const pairKey = `${edge.toId}\u0001${edge.fromId}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const list = reverse.get(edge.toId) ?? [];
    list.push({ fromId: edge.fromId, edgeId: edge.id });
    reverse.set(edge.toId, list);
  }

  interface ReachResult {
    readonly count: number;
    readonly edgeIds: string[];
  }
  // Canonical allocation order: sorted distinct eligible target ids.
  const distinctTargets = [...new Set(eligible.map((f) => f.targetId))].sort();
  const reachByTarget = new Map<string, ReachResult | undefined>();
  let examinations = 0;
  let exhausted = false;
  for (const targetId of distinctTargets) {
    if (exhausted) {
      reachByTarget.set(targetId, undefined);
      continue;
    }
    const seen = new Set<string>([targetId]);
    const traversedEdgeIds: string[] = [];
    const queue: string[] = [targetId];
    let head = 0;
    let complete = true;
    while (head < queue.length) {
      const current = queue[head++] as string;
      for (const dep of reverse.get(current) ?? []) {
        examinations += 1;
        if (examinations > budget) {
          exhausted = true;
          complete = false;
          break;
        }
        if (seen.has(dep.fromId)) continue;
        seen.add(dep.fromId);
        traversedEdgeIds.push(dep.edgeId);
        queue.push(dep.fromId);
      }
      if (!complete) break;
    }
    // Partial computations are never cached as complete (MEDIUM-1).
    reachByTarget.set(
      targetId,
      complete ? { count: seen.size - 1, edgeIds: traversedEdgeIds.sort() } : undefined,
    );
  }

  const churnCounts =
    input.history !== undefined && !input.history.shallow
      ? computePathChurn(input.history)
      : undefined;

  const assessments: RiskAssessment[] = [];

  for (const finding of eligible) {
    const severity = severityForFinding(finding, ctx);

    const fanInNeighbors = reverse.get(finding.targetId) ?? [];
    const reach = reachByTarget.get(finding.targetId);

    const recsForFinding = recsByFinding.get(finding.id) ?? [];
    const strong = recsForFinding.some(
      (r) =>
        r.tier === 1 &&
        r.basis === "symbol-reference" &&
        (r.certainty === "confirmed" || r.certainty === "probable"),
    );
    let coverageFraction: number | null = null;
    if (input.coverage.status !== "not-provided") {
      if (finding.targetType === "symbol") {
        const obs = coverageSymbolById.get(finding.targetId);
        coverageFraction = obs !== undefined && obs.state !== "stale" ? obs.fraction : null;
      } else {
        const obs = coverageFileByPath.get(finding.targetPath);
        coverageFraction = obs !== undefined && !obs.stale ? obs.fraction : null;
      }
    }
    const weakByCoverage = coverageFraction !== null && coverageFraction >= 0.5;
    const testGapValue = strong ? 0 : recsForFinding.length > 0 || weakByCoverage ? 0.5 : 1;

    // Available history: count 0 is a present value (full model).
    const churnRaw =
      churnCounts !== undefined ? (churnCounts.get(finding.targetPath) ?? 0) : undefined;

    interface FactorValue {
      readonly id: RiskFactorId;
      readonly raw: number;
      readonly normalized: number;
      readonly evidenceIds: string[];
    }
    const values: FactorValue[] = [
      {
        id: "changeSeverity",
        raw: severity.value,
        normalized: Math.min(1, Math.max(0, severity.value)),
        evidenceIds: severity.evidenceIds,
      },
      {
        id: "fanIn",
        raw: fanInNeighbors.length,
        normalized: logNormalized(fanInNeighbors.length, FAN_IN_CAP),
        evidenceIds: fanInNeighbors
          .slice(0, MAX_FACTOR_EVIDENCE)
          .map((n) => evidenceId(n.edgeId)),
      },
    ];
    if (reach !== undefined) {
      values.push({
        id: "transitiveReach",
        raw: reach.count,
        normalized: logNormalized(reach.count, REACH_CAP),
        evidenceIds: reach.edgeIds.slice(0, MAX_FACTOR_EVIDENCE).map(evidenceId),
      });
    }
    values.push(
      {
        id: "testGap",
        raw: testGapValue,
        normalized: testGapValue,
        evidenceIds: recsForFinding.flatMap((r) => r.evidenceRefs ?? []).slice(0, MAX_FACTOR_EVIDENCE),
      },
      {
        id: "publicSurface",
        raw: finding.classification === "public-surface" ? 1 : 0,
        normalized: finding.classification === "public-surface" ? 1 : 0,
        // No borrowed path evidence: classification provenance is the
        // entry-point set, recorded on the finding itself.
        evidenceIds: [],
      },
    );
    if (churnRaw !== undefined) {
      values.push({
        id: "historicalChurn",
        raw: churnRaw,
        normalized: logNormalized(churnRaw, CHURN_CAP),
        evidenceIds: [],
      });
    }

    const mode: RiskAssessment["mode"] =
      values.length === FACTOR_ORDER.length ? "full" : "reduced";
    const totalWeight = values.reduce((sum, v) => sum + BASE_WEIGHTS[v.id], 0);
    let weightedSum = 0;
    const factors: RiskFactorAssessment[] = values.map((v) => {
      const weight = BASE_WEIGHTS[v.id] / totalWeight;
      const contribution = weight * v.normalized;
      weightedSum += contribution;
      return {
        id: v.id,
        rawValue: v.raw,
        normalized: v.normalized,
        weight: round4(weight),
        contribution: round4(contribution),
        evidenceIds: v.evidenceIds,
      };
    });
    // Assessment-level evidence floor (§11.2): fall back to the finding's
    // primary-path evidence when no factor cites anything.
    if (factors.every((f) => f.evidenceIds.length === 0)) {
      const severityFactor = factors[0] as RiskFactorAssessment;
      severityFactor.evidenceIds = finding.evidenceRefs.slice(0, MAX_FACTOR_EVIDENCE);
    }
    const score = Math.round(100 * weightedSum);
    const clampedScore = Math.min(100, Math.max(0, score));

    assessments.push({
      id: riskAssessmentId(finding.id, RISK_MODEL_VERSION),
      findingId: finding.id,
      score: clampedScore,
      band: bandFor(clampedScore),
      modelVersion: RISK_MODEL_VERSION,
      mode,
      factors,
    });
  }

  return assessments;
}
