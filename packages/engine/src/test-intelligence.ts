/**
 * Phase 4 test intelligence (ADR-031, P4-1): deterministic test discovery
 * and test-to-code mapping over the head graph. Never executes tests.
 *
 * - Discovery: analyzer framework-evidence detection joined with snapshot
 *   RawPath identity (by display path).
 * - Tier 1: resolved edges from test nodes — symbol-level (edge to the
 *   affected symbol) or file-level (test file import edge to the affected
 *   file). Certainty/confidence follow the underlying edge (R9).
 * - Tier 2: path conventions generated from the target path.
 * - Tier 4: bounded historical co-change (≥2 shared commits), always
 *   `inferred` at nominal 0.40.
 * - Tier 3 never names a test in v1 (aggregate coverage; P4-2).
 *
 * Recommendations are anchored at the finding target; ranking is tier,
 * then finding depth (graph distance), then test path. One recommendation
 * per (finding, test file) — best tier/basis wins. Test-gap rows are
 * emitted for eligible findings (scored pass, non-test-only, non-unknown)
 * without a strong (symbol-level Tier 1) mapping.
 */
import {
  ChangeImpactError,
  evidenceId,
  testGapId,
  testRecommendationId,
  type AnalysisArtifacts,
  type AnalysisGap,
  type CommitHistory,
  type CoverageResult,
  type CoverageState,
  type DependencyEdge,
  type ImpactFinding,
  type ScanManifest,
  type Snapshot,
  type TestFileInfo,
  type TestGapFinding,
  type TestIntelligenceResult,
  type TestRecommendation,
} from "@changeimpact/core";
import { detectTestFiles } from "@changeimpact/analyzer-ts";
import { buildEvidenceForEdges } from "./impact.js";

export interface TestIntelligenceOptions {
  /** Per-finding recommendation cap (default 20, deterministic truncation). */
  readonly maxRecommendationsPerFinding?: number;
}

interface ResolvedTestIntelligenceOptions {
  readonly maxRecommendationsPerFinding: number;
}

function resolveOptions(options: TestIntelligenceOptions = {}): ResolvedTestIntelligenceOptions {
  const maxRecommendationsPerFinding = options.maxRecommendationsPerFinding ?? 20;
  if (
    !Number.isSafeInteger(maxRecommendationsPerFinding) ||
    maxRecommendationsPerFinding < 1 ||
    maxRecommendationsPerFinding > 10_000
  ) {
    throw new ChangeImpactError("E_USAGE", "Invalid maxRecommendationsPerFinding bound.");
  }
  return { maxRecommendationsPerFinding };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Join analyzer detection with snapshot RawPath identity by display path. */
export function discoverTests(
  manifest: ScanManifest,
  snapshot?: Snapshot,
): TestFileInfo[] {
  const detected = detectTestFiles(manifest);
  const seen = new Set(detected.map((d) => d.path));
  // Union with scanner classification: files repo-intel marked as tests
  // (case-insensitive conventions) are candidates even if analyzer
  // path regexes missed them (ADR-031 R11 parity).
  for (const file of manifest.files) {
    if (file.isTest && !seen.has(file.path)) {
      detected.push({
        fileId: `file:${file.path}`,
        path: file.path,
        framework: "unknown",
        detectionReasons: ["path:scanner-is-test"],
        declarations: [],
      });
      seen.add(file.path);
    }
  }
  detected.sort((a, b) => compareCodeUnits(a.path, b.path));
  if (snapshot === undefined) return detected;
  const rawByDisplay = new Map(snapshot.tree.map((e) => [e.path.display, e.path] as const));
  return detected.map((info) => {
    const rawPath = rawByDisplay.get(info.path);
    return rawPath === undefined ? info : { ...info, rawPath };
  });
}

/**
 * Commits countable for co-change/churn. The shallow boundary commit is
 * already excluded by git-intel (parent-absence detection, ADR-031 R12);
 * the engine trusts the provided window as-is.
 */
function countableCommits(history: CommitHistory): CommitHistory["commits"] {
  return history.commits;
}

/** Per-path commit counts over a bounded history window (churn input, P4-3). */
export function computePathChurn(history: CommitHistory): Map<string, number> {
  const counts = new Map<string, number>();
  for (const commit of countableCommits(history)) {
    for (const path of commit.paths) {
      counts.set(path.display, (counts.get(path.display) ?? 0) + 1);
    }
  }
  return counts;
}

function cochangeCounts(
  history: CommitHistory,
  testPaths: ReadonlySet<string>,
): Map<string, Map<string, number>> {
  const bySource = new Map<string, Map<string, number>>();
  for (const commit of countableCommits(history)) {
    const displays = [...new Set(commit.paths.map((p) => p.display))];
    const testsHere = displays.filter((d) => testPaths.has(d));
    if (testsHere.length === 0) continue;
    for (const source of displays) {
      if (testPaths.has(source)) continue;
      const perTest = bySource.get(source) ?? new Map<string, number>();
      for (const testPath of testsHere) {
        perTest.set(testPath, (perTest.get(testPath) ?? 0) + 1);
      }
      bySource.set(source, perTest);
    }
  }
  return bySource;
}

function splitStemExt(path: string): { dir: string; stem: string; ext: string } {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  if (dot > 0) return { dir, stem: base.slice(0, dot), ext: base.slice(dot) };
  return { dir, stem: base, ext: "" };
}

/** Deterministic Tier 2 candidate test paths for a source path. */
export function tier2CandidatePaths(targetPath: string): string[] {
  const { dir, stem, ext } = splitStemExt(targetPath);
  const join = (...parts: string[]): string => parts.filter((p) => p.length > 0).join("/");
  const rel = targetPath.startsWith("src/") ? targetPath.slice(4) : targetPath;
  const relParts = splitStemExt(rel);
  const candidates = [
    join(dir, `${stem}.test${ext}`),
    join(dir, `${stem}.spec${ext}`),
    join(dir, "__tests__", `${stem}.test${ext}`),
    join(dir, "__tests__", `${stem}.spec${ext}`),
    join(dir, "__tests__", `${stem}${ext}`),
    join("test", relParts.dir, `${relParts.stem}.test${relParts.ext}`),
    join("tests", relParts.dir, `${relParts.stem}.test${relParts.ext}`),
    join("test", relParts.dir, `${relParts.stem}.spec${relParts.ext}`),
    join("tests", relParts.dir, `${relParts.stem}.spec${relParts.ext}`),
    join("__tests__", relParts.dir, `${relParts.stem}.test${relParts.ext}`),
  ];
  return [...new Set(candidates)].filter((c) => c !== targetPath).sort(compareCodeUnits);
}

const FILE_EDGE_KINDS = new Set(["import", "type-import", "dynamic-import", "re-export", "require"]);

function coverageStateFor(
  finding: ImpactFinding,
  coverage: CoverageResult | undefined,
): CoverageState {
  if (coverage === undefined || coverage.status === "not-provided") return "not-provided";
  if (finding.targetType === "symbol") {
    const obs = coverage.symbols.find((s) => s.symbolId === finding.targetId);
    return obs === undefined ? "no-coverage-data" : obs.state;
  }
  const fileObs = coverage.files.find((f) => f.path === finding.targetPath);
  if (fileObs === undefined) return "no-coverage-data";
  if (fileObs.stale) return "stale";
  if (fileObs.fraction === null) return "no-coverage-data";
  if (fileObs.fraction === 0) return "observed-uncovered";
  if (fileObs.fraction === 1) return "observed-covered";
  return "partially-mapped";
}

interface Candidate {
  testFileId: string;
  testPath: string;
  tier: 1 | 2 | 4;
  basis: TestRecommendation["basis"];
  certainty: TestRecommendation["certainty"];
  confidence: number;
  edgeId: string;
  evidenceRefs: string[];
  evidenceEdges: DependencyEdge[];
  cochangeCount?: number;
}

function candidateRank(c: Candidate): readonly [number, number, string] {
  // Lower tier wins; within Tier 1 symbol-reference beats file-import.
  const basisRank = c.basis === "symbol-reference" ? 0 : 1;
  return [c.tier, basisRank, c.testPath] as const;
}

export function computeTestIntelligence(input: {
  readonly artifacts: AnalysisArtifacts;
  readonly manifest: ScanManifest;
  readonly snapshot?: Snapshot;
  readonly findings: readonly ImpactFinding[];
  readonly history?: CommitHistory | undefined;
  readonly coverage?: CoverageResult;
  readonly options?: TestIntelligenceOptions;
}): TestIntelligenceResult {
  const resolved = resolveOptions(input.options);
  const { artifacts } = input;
  const testFiles = discoverTests(input.manifest, input.snapshot);
  const testFileById = new Map(testFiles.map((t) => [t.fileId, t] as const));
  const testPaths = new Set(testFiles.map((t) => t.path));
  const gaps: AnalysisGap[] = [];

  let cochange: Map<string, Map<string, number>> | undefined;
  if (input.history !== undefined) {
    cochange = cochangeCounts(input.history, testPaths);
    if (input.history.shallow) {
      gaps.push({ code: "history-shallow", detail: "shallow-window", count: 1 });
    }
  }

  const symbolById = new Map(artifacts.symbols.map((s) => [s.id, s] as const));
  const isTestNode = (nodeId: string): boolean => {
    if (testFileById.has(nodeId)) return true;
    const symbol = symbolById.get(nodeId);
    return symbol !== undefined && testFileById.has(symbol.fileId);
  };

  const recommendations: TestRecommendation[] = [];
  const testGaps: TestGapFinding[] = [];
  const keptEvidenceEdges: DependencyEdge[] = [];
  let droppedByCap = 0;

  const eligible = input.findings.filter(
    (f) =>
      (f.certainty === "confirmed" || f.certainty === "probable") &&
      f.classification !== "test-only" &&
      f.classification !== "unknown",
  );
  if (input.history === undefined && eligible.length > 0) {
    gaps.push({ code: "history-unavailable", detail: "cochange-unavailable", count: 1 });
  }

  for (const finding of eligible) {
    const targetFileId =
      finding.targetType === "file"
        ? finding.targetId
        : symbolById.get(finding.targetId)?.fileId;
    const candidates = new Map<string, Candidate>();

    const consider = (candidate: Candidate): void => {
      const existing = candidates.get(candidate.testFileId);
      if (existing === undefined) {
        candidates.set(candidate.testFileId, candidate);
        return;
      }
      const a = candidateRank(candidate);
      const b = candidateRank(existing);
      if (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) {
        candidates.set(candidate.testFileId, candidate);
      } else if (a[0] === b[0] && a[1] === b[1]) {
        // Equal rank: merge evidence deterministically (winner by
        // confidence, then smallest edge id) regardless of edge order.
        const mergedRefs = [...new Set([...existing.evidenceRefs, ...candidate.evidenceRefs])].sort(compareCodeUnits);
        const mergedEdges = [...existing.evidenceEdges, ...candidate.evidenceEdges.filter((e) => !existing.evidenceEdges.some((x) => x.id === e.id))];
        const winner =
          candidate.confidence > existing.confidence ||
          (candidate.confidence === existing.confidence && candidate.edgeId < existing.edgeId)
            ? candidate
            : existing;
        candidates.set(candidate.testFileId, {
          ...winner,
          evidenceRefs: mergedRefs,
          evidenceEdges: mergedEdges,
        });
      }
    };

    for (const edge of artifacts.edges) {
      // Unknown/unresolved edges never support a Tier 1 mapping (R9/R11).
      if (!edge.resolved || edge.certainty === "unknown") continue;
      if (!isTestNode(edge.fromId)) continue;
      const testFile = testFileById.get(
        symbolById.get(edge.fromId)?.fileId ?? edge.fromId,
      );
      if (testFile === undefined) continue;
      if (finding.targetType === "symbol" && edge.toId === finding.targetId) {
        consider({
          testFileId: testFile.fileId,
          testPath: testFile.path,
          tier: 1,
          basis: "symbol-reference",
          certainty: edge.certainty,
          confidence: edge.confidence,
          edgeId: edge.id,
          evidenceRefs: [evidenceId(edge.id)],
          evidenceEdges: [edge],
        });
      } else if (
        targetFileId !== undefined &&
        edge.toId === targetFileId &&
        FILE_EDGE_KINDS.has(edge.kind) &&
        edge.fromType === "file"
      ) {
        consider({
          testFileId: testFile.fileId,
          testPath: testFile.path,
          tier: 1,
          basis: "file-import",
          certainty: edge.certainty,
          confidence: edge.confidence,
          edgeId: edge.id,
          evidenceRefs: [evidenceId(edge.id)],
          evidenceEdges: [edge],
        });
      }
    }

    for (const candidatePath of tier2CandidatePaths(finding.targetPath)) {
      const testFile = testFiles.find((t) => t.path === candidatePath);
      if (testFile === undefined) continue;
      consider({
        testFileId: testFile.fileId,
        testPath: testFile.path,
        tier: 2,
        basis: "path-convention",
        certainty: "inferred",
        confidence: 0.7,
        edgeId: "",
        evidenceRefs: [],
        evidenceEdges: [],
      });
    }

    if (cochange !== undefined) {
      const perTest = cochange.get(finding.targetPath);
      if (perTest !== undefined) {
        for (const [testPath, count] of perTest) {
          if (count < 2) continue;
          const testFile = testFiles.find((t) => t.path === testPath);
          if (testFile === undefined) continue;
          consider({
            testFileId: testFile.fileId,
            testPath: testFile.path,
            tier: 4,
            basis: "cochange",
            certainty: "inferred",
            confidence: 0.4,
            edgeId: "",
            evidenceRefs: [],
            evidenceEdges: [],
            cochangeCount: count,
          });
        }
      }
    }

    const ranked = [...candidates.values()].sort((a, b) => {
      const ra = candidateRank(a);
      const rb = candidateRank(b);
      return ra[0] - rb[0] || compareCodeUnits(a.testPath, b.testPath) || ra[1] - rb[1];
    });
    const kept = ranked.slice(0, resolved.maxRecommendationsPerFinding);
    droppedByCap += ranked.length - kept.length;

    let hasStrong = false;
    for (const candidate of kept) {
      // Strong (R9/R11): symbol-level Tier 1 with confirmed/probable
      // certainty. Inferred symbol-level Tier 1 stays weak.
      if (
        candidate.tier === 1 &&
        candidate.basis === "symbol-reference" &&
        (candidate.certainty === "confirmed" || candidate.certainty === "probable")
      ) {
        hasStrong = true;
      }
      keptEvidenceEdges.push(...candidate.evidenceEdges);
      recommendations.push({
        id: testRecommendationId(finding.id, candidate.testFileId, candidate.tier, candidate.basis),
        findingId: finding.id,
        targetType: finding.targetType,
        targetId: finding.targetId,
        targetPath: finding.targetPath,
        testFileId: candidate.testFileId,
        testPath: candidate.testPath,
        tier: candidate.tier,
        certainty: candidate.certainty,
        confidence: candidate.confidence,
        basis: candidate.basis,
        graphDistance: finding.depth,
        ...(candidate.cochangeCount !== undefined ? { cochangeCount: candidate.cochangeCount } : {}),
        ...(candidate.evidenceRefs.length > 0 ? { evidenceRefs: candidate.evidenceRefs } : {}),
      });
    }

    if (!hasStrong) {
      const reason = kept.length > 0 ? "weak-mapping-only" : "no-mapping";
      testGaps.push({
        id: testGapId(finding.id, reason),
        findingId: finding.id,
        targetType: finding.targetType,
        targetId: finding.targetId,
        targetPath: finding.targetPath,
        reason,
        coverageState: coverageStateFor(finding, input.coverage),
      });
    }
  }

  if (droppedByCap > 0) {
    gaps.push({ code: "gap-limit", detail: "recommendation-cap", count: droppedByCap });
  }

  recommendations.sort(
    (a, b) =>
      compareCodeUnits(a.targetPath, b.targetPath) ||
      compareCodeUnits(a.targetType, b.targetType) ||
      a.tier - b.tier ||
      a.graphDistance - b.graphDistance ||
      compareCodeUnits(a.testPath, b.testPath) ||
      compareCodeUnits(a.id, b.id),
  );
  testGaps.sort(
    (a, b) =>
      compareCodeUnits(a.targetPath, b.targetPath) ||
      compareCodeUnits(a.targetType, b.targetType) ||
      compareCodeUnits(a.id, b.id),
  );
  gaps.sort(
    (a, b) =>
      compareCodeUnits(a.code, b.code) ||
      compareCodeUnits(a.detail, b.detail),
  );

  return {
    testFiles,
    recommendations,
    testGaps,
    evidence: buildEvidenceForEdges(keptEvidenceEdges, artifacts),
    gaps,
  };
}
