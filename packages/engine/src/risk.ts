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
      return gainedDefault ? 0.5 : 0.85;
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

interface SeverityResult {
  readonly value: number;
  readonly evidenceIds: string[];
}

function severityForFinding(
  finding: ImpactFinding,
  baseArtifacts: AnalysisArtifacts,
  headArtifacts: AnalysisArtifacts,
  changeSet: GitChangeSet,
  symbolChanges: readonly SymbolChange[],
): SeverityResult {
  const headSymbolById = new Map(headArtifacts.symbols.map((s) => [s.id, s] as const));
  const baseSymbolById = new Map(baseArtifacts.symbols.map((s) => [s.id, s] as const));
  const seedIsSymbol = finding.seedId.startsWith("symbol:");

  if (seedIsSymbol) {
    const matching = symbolChanges.filter((c) => c.newSymbolId === finding.seedId);
    let best = 0.3;
    const evidenceIds: string[] = [];
    for (const change of matching) {
      const value = severityForSymbolChange(
        change,
        change.oldSymbolId !== undefined ? baseSymbolById.get(change.oldSymbolId) : undefined,
        headSymbolById.get(finding.seedId),
      );
      if (evidenceIds.length === 0 || value > best) best = value;
      evidenceIds.push(change.id);
    }
    return { value: best, evidenceIds: evidenceIds.slice(0, MAX_FACTOR_EVIDENCE) };
  }

  // File seed: max severity over symbol changes in that file, else the
  // file-kind fallback (R11 precedence: matrix incl. file-level wins).
  const headFile = headArtifacts.files.find((f) => f.id === finding.seedId);
  const fileChange = changeSet.files.find((f) => {
    const headId = f.newPath?.display;
    return headId !== undefined && headArtifacts.files.some((hf) => hf.id === finding.seedId && hf.path === headId);
  });
  const inFile = symbolChanges.filter(
    (c) => headFile !== undefined && c.targetPath.display === headFile.path,
  );
  if (inFile.length > 0) {
    let best = 0;
    const evidenceIds: string[] = [];
    for (const change of inFile) {
      const value = severityForSymbolChange(
        change,
        change.oldSymbolId !== undefined ? baseSymbolById.get(change.oldSymbolId) : undefined,
        change.newSymbolId !== undefined ? headSymbolById.get(change.newSymbolId) : undefined,
      );
      if (value > best) best = value;
      evidenceIds.push(change.id);
    }
    return { value: best, evidenceIds: evidenceIds.slice(0, MAX_FACTOR_EVIDENCE) };
  }
  const fallback = fileChange?.kind === "added" ? 0.25 : 0.3;
  return {
    value: fallback,
    evidenceIds: fileChange !== undefined ? [fileChange.id] : [],
  };
}

export interface RiskOptions {
  /** Aggregate reach-computation node-visit budget (default 50,000). */
  readonly maxTraversalNodes?: number;
}

/**
 * Compute one assessment per eligible finding. Findings keep engine
 * order; assessments are deterministic for identical inputs.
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

  const eligible = input.findings.filter(
    (f) =>
      (f.certainty === "confirmed" || f.certainty === "probable") &&
      f.classification !== "test-only" &&
      f.classification !== "unknown",
  );
  if (eligible.length === 0) return [];

  // Scored reverse adjacency (dependency -> dependents), edges sorted.
  const reverse = new Map<string, { fromId: string; edgeId: string }[]>();
  const knownNodes = new Set<string>([
    ...headArtifacts.files.map((f) => f.id),
    ...headArtifacts.symbols.map((s) => s.id),
  ]);
  for (const edge of headArtifacts.edges) {
    if (!edge.resolved || (edge.certainty !== "confirmed" && edge.certainty !== "probable")) {
      continue;
    }
    if (!knownNodes.has(edge.fromId) || !knownNodes.has(edge.toId)) continue;
    const list = reverse.get(edge.toId) ?? [];
    list.push({ fromId: edge.fromId, edgeId: edge.id });
    reverse.set(edge.toId, list);
  }
  for (const list of reverse.values()) {
    list.sort((a, b) => (a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0));
  }

  const fanInOf = (targetId: string): { count: number; edgeIds: string[] } => {
    const list = reverse.get(targetId) ?? [];
    const seen = new Set<string>();
    const edgeIds: string[] = [];
    for (const e of list) {
      if (!seen.has(e.fromId)) {
        seen.add(e.fromId);
        edgeIds.push(e.edgeId);
      }
    }
    return { count: seen.size, edgeIds };
  };

  // Reach with one aggregate visit budget (memoized per target).
  let visits = 0;
  let budgetExhausted = false;
  const reachCache = new Map<string, number>();
  const reachOf = (targetId: string): number | undefined => {
    const cached = reachCache.get(targetId);
    if (cached !== undefined) return cached;
    if (budgetExhausted) return undefined;
    const seen = new Set<string>([targetId]);
    const queue = [targetId];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const dep of reverse.get(current) ?? []) {
        if (seen.has(dep.fromId)) continue;
        visits += 1;
        if (visits > budget) {
          budgetExhausted = true;
          reachCache.set(targetId, seen.size - 1);
          return undefined;
        }
        seen.add(dep.fromId);
        queue.push(dep.fromId);
      }
    }
    const reach = seen.size - 1;
    reachCache.set(targetId, reach);
    return reach;
  };

  const churnCounts =
    input.history !== undefined && !input.history.shallow
      ? computePathChurn(input.history)
      : undefined;

  const assessments: RiskAssessment[] = [];

  for (const finding of eligible) {
    const severity = severityForFinding(
      finding,
      input.baseArtifacts,
      headArtifacts,
      input.changeSet,
      input.symbolChanges,
    );

    const fanIn = fanInOf(finding.targetId);
    const reach = reachOf(finding.targetId);

    const recsForFinding = input.testIntelligence.recommendations.filter(
      (r) => r.findingId === finding.id,
    );
    const strong = recsForFinding.some(
      (r) =>
        r.tier === 1 &&
        r.basis === "symbol-reference" &&
        (r.certainty === "confirmed" || r.certainty === "probable"),
    );
    let coverageFraction: number | null = null;
    if (input.coverage.status !== "not-provided") {
      if (finding.targetType === "symbol") {
        const obs = input.coverage.symbols.find((s) => s.symbolId === finding.targetId);
        coverageFraction = obs !== undefined && obs.state !== "stale" ? obs.fraction : null;
      } else {
        const obs = input.coverage.files.find((f) => f.path === finding.targetPath);
        coverageFraction =
          obs !== undefined && !obs.stale ? obs.fraction : null;
      }
    }
    const weakByCoverage = coverageFraction !== null && coverageFraction >= 0.5;
    const testGapValue = strong ? 0 : recsForFinding.length > 0 || weakByCoverage ? 0.5 : 1;

    const churnRaw =
      churnCounts?.get(finding.targetPath) ?? undefined;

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
        raw: fanIn.count,
        normalized: logNormalized(fanIn.count, FAN_IN_CAP),
        evidenceIds: fanIn.edgeIds.slice(0, MAX_FACTOR_EVIDENCE).map(evidenceId),
      },
    ];
    if (reach !== undefined) {
      values.push({
        id: "transitiveReach",
        raw: reach,
        normalized: logNormalized(reach, REACH_CAP),
        evidenceIds: finding.evidenceRefs.slice(0, MAX_FACTOR_EVIDENCE),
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
        evidenceIds:
          finding.classification === "public-surface"
            ? finding.evidenceRefs.slice(0, MAX_FACTOR_EVIDENCE)
            : [],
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
    // Factors are already in FACTOR_ORDER by construction (churn/reach
    // appended in order); assert the invariant cheaply in debug terms.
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
