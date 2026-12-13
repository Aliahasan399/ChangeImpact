import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evidenceId } from "@changeimpact/core";
import {
  buildEvidenceForEdges,
  computeRiskAssessments,
  runChangeAnalysis,
} from "@changeimpact/engine";
import {
  buildChangeReport,
  buildImpactReport,
  parseImpactReport,
  renderMarkdownReport,
  stringifyImpactReport,
  type ImpactReport,
} from "@changeimpact/report";
import type {
  AnalysisArtifacts,
  DependencyEdge,
  FileNode,
  ImpactFinding,
  SymbolNode,
} from "@changeimpact/core";
import {
  createFixtureERepo,
  removeFixtureERepo,
  type FixtureERepo,
} from "../../../test/helpers/fixture-e.js";
import { fixturePath } from "../../../test/helpers/repo.js";

/**
 * Fixture Repo E (Phase 4 closure): ground truth in
 * `fixtures/fixture-e/ground-truth.json` was authored from the fixture
 * design before implementation outputs were captured. Golden JSON +
 * Markdown are normalized only for analysisId/gitVersion/repositoryId
 * (JSON) and the Git line (Markdown).
 */

let repo: FixtureERepo | undefined;
afterEach(() => {
  if (repo !== undefined) {
    removeFixtureERepo(repo.dir);
    repo = undefined;
  }
});

function istanbulFor(list: { line: number; count: number }[]): Record<string, unknown> {
  const statementMap: Record<string, unknown> = {};
  const s: Record<string, number> = {};
  list.forEach((st, i) => {
    statementMap[String(i)] = {
      start: { line: st.line, column: 0 },
      end: { line: st.line, column: 10 },
    };
    s[String(i)] = st.count;
  });
  return { statementMap, s, fnMap: {}, f: {}, branchMap: {}, b: {} };
}

async function analyzeCoverage() {
  repo = createFixtureERepo();
  const rootPosix = repo.dir.replaceAll("\\", "/");
  const artifact = {
    [`${rootPosix}/src/core.ts`]: istanbulFor([
      { line: 3, count: 1 },
      { line: 5, count: 3 },
    ]),
    [`${rootPosix}/src/service.ts`]: istanbulFor([
      { line: 3, count: 0 },
      { line: 5, count: 0 },
    ]),
    [`${rootPosix}/src/lib/util.ts`]: istanbulFor([
      { line: 1, count: 1 },
      { line: 2, count: 0 },
    ]),
  };
  const result = await runChangeAnalysis({
    root: repo.dir,
    base: repo.base,
    head: repo.head,
    comparison: "direct",
    coverage: { bytes: Buffer.from(JSON.stringify(artifact), "utf8") },
  });
  const referenced = new Set<string>();
  for (const a of result.riskAssessments) {
    for (const f of a.factors) for (const id of f.evidenceIds) referenced.add(id);
  }
  const impactReport = buildImpactReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
    impact: result.impact,
    testIntelligence: result.testIntelligence,
    riskAssessments: result.riskAssessments,
    coverage: result.coverage,
    additionalEvidence: buildEvidenceForEdges(
      result.headArtifacts.edges.filter((e) => referenced.has(evidenceId(e.id))),
      result.headArtifacts,
    ),
  });
  const changeReport = buildChangeReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
  });
  return { result, impactReport, changeReport };
}

function normalizeJson(report: ImpactReport): unknown {
  const clone = JSON.parse(stringifyImpactReport(report)) as ImpactReport;
  clone.scan.analysisId = "ANALYSIS_ID";
  clone.scan.gitVersion = "GIT_VERSION";
  clone.scan.repositoryId = "REPOSITORY_ID";
  // Artifact digest hashes keys containing the temp repo path.
  if (clone.schemaVersion === "1.1" && clone.coverage.artifactDigest !== undefined) {
    clone.coverage.artifactDigest = "ARTIFACT_DIGEST";
  }
  return clone;
}

function normalizeMd(md: string): string {
  return md
    .replace(/^- Git: .*$/mu, "- Git: GIT_VERSION")
    .replace(/Artifact digest: [0-9a-f]{64}/gu, "Artifact digest: ARTIFACT_DIGEST");
}

interface GroundTruth {
  discovery: { path: string; framework: string }[];
  notDiscoveredPaths: string[];
  expectedRecommendations: {
    tier: number;
    basis: string;
    testPath: string;
    targetType: string;
    targetPath: string;
  }[];
  expectedTestGaps: {
    targetType: string;
    targetPath: string;
    reason: string;
    coverageState: string;
  }[];
  expectedRisk: {
    targetType: string;
    targetPath: string;
    score: number;
    band: string;
    severity: number;
    testGap: number;
  }[];
  coverageExpectations: Record<string, number>;
  negativeControls: string[];
}

describe("Fixture Repo E (Phase 4 closure)", () => {
  it("matches hand-authored ground truth for discovery, tiers, gaps, and risk", { timeout: 120_000 }, async () => {
    const { result } = await analyzeCoverage();
    const groundTruth = JSON.parse(
      readFileSync(path.join(fixturePath("fixture-e"), "ground-truth.json"), "utf8"),
    ) as GroundTruth;

    const discovered = result.testIntelligence.testFiles
      .map((t) => ({ path: t.path, framework: t.framework }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    expect(discovered).toEqual(
      [...groundTruth.discovery].sort((a, b) => (a.path < b.path ? -1 : 1)),
    );
    for (const p of groundTruth.notDiscoveredPaths) {
      expect(result.testIntelligence.testFiles.some((t) => t.path === p)).toBe(false);
    }

    // Exact recommendation set from ground truth (tier/basis/test/target).
    const recKey = (r: { tier: number; basis: string; testPath: string; targetType: string; targetPath: string }) =>
      `${r.tier}|${r.basis}|${r.testPath}|${r.targetType}:${r.targetPath}`;
    const actualRecs = result.testIntelligence.recommendations.map(recKey).sort();
    const expectedRecs = groundTruth.expectedRecommendations.map(recKey).sort();
    expect(actualRecs).toEqual(expectedRecs);
    // Tier 4 carries its co-change count (>= 2 per ground truth history).
    for (const r of result.testIntelligence.recommendations) {
      if (r.tier === 4) expect(r.cochangeCount).toBeGreaterThanOrEqual(2);
    }

    const gapKey = (g: { targetType: string; targetPath: string; reason: string; coverageState: string }) =>
      `${g.targetType}:${g.targetPath}|${g.reason}|${g.coverageState}`;
    expect(result.testIntelligence.testGaps.map(gapKey).sort()).toEqual(
      groundTruth.expectedTestGaps.map(gapKey).sort(),
    );

    const byTarget = new Map(
      result.riskAssessments.map((a) => {
        const finding = result.impact.findings.find((f) => f.id === a.findingId);
        return [`${finding?.targetType}:${finding?.targetPath}`, a] as const;
      }),
    );
    for (const expected of groundTruth.expectedRisk) {
      const assessment = byTarget.get(`${expected.targetType}:${expected.targetPath}`);
      expect(assessment, `${expected.targetType}:${expected.targetPath}`).toMatchObject({
        score: expected.score,
        band: expected.band,
        mode: "full",
      });
      expect(assessment?.factors.find((f) => f.id === "changeSeverity")?.rawValue).toBe(expected.severity);
      expect(assessment?.factors.find((f) => f.id === "testGap")?.normalized).toBe(expected.testGap);
    }

    for (const [p, fraction] of Object.entries(groundTruth.coverageExpectations)) {
      expect(result.coverage.files.find((f) => f.path === p)?.fraction).toBe(fraction);
    }
  });

  it("matches golden JSON and Markdown (normalized identity fields)", { timeout: 120_000 }, async () => {
    const { impactReport, changeReport } = await analyzeCoverage();
    expect(parseImpactReport(impactReport)).toEqual(impactReport);
    const goldenJson = JSON.parse(
      readFileSync(path.join(fixturePath("fixture-e"), "expected-impact-report.json"), "utf8"),
    ) as unknown;
    expect(normalizeJson(impactReport)).toEqual(goldenJson);

    const md = renderMarkdownReport({ changeReport, impactReport });
    const goldenMd = readFileSync(
      path.join(fixturePath("fixture-e"), "expected-markdown.md"),
      "utf8",
    );
    expect(normalizeMd(md)).toBe(goldenMd);
    expect(md).not.toContain(repo!.dir);
    expect(md).not.toContain("src/unrelated.test.ts for");
  });
});

describe("calibration monotonicity experiments", () => {
  function synthGraph(fanInCount: number, chainLength: number): AnalysisArtifacts {
    const files: FileNode[] = [file("src/t.ts"), file("src/core.ts")];
    const symbols: SymbolNode[] = [
      symbol("src/t.ts", "t"),
      symbol("src/core.ts", "core"),
    ];
    const edges: DependencyEdge[] = [];
    const head = symbols[0] as SymbolNode;
    for (let i = 0; i < fanInCount; i += 1) {
      const dep = symbol("src/t.ts", `fan${i}`, { exported: false });
      symbols.push(dep);
      edges.push(edge(`ef${i}`, dep.id, head.id));
    }
    let prev = head;
    for (let i = 0; i < chainLength; i += 1) {
      const node = symbol("src/t.ts", `chain${i}`, { exported: false });
      symbols.push(node);
      edges.push(edge(`ec${i}`, node.id, prev.id));
      prev = node;
    }
    return artifacts(files, symbols, edges);
  }

  function file(p: string): FileNode {
    return {
      id: `file:${p}`,
      path: p,
      language: "typescript",
      contentHash: "0".repeat(64),
      loc: 1,
      isTest: false,
    };
  }
  function symbol(p: string, name: string, opts: { exported?: boolean } = {}): SymbolNode {
    return {
      id: `symbol:${p}#${name}@0:function`,
      fileId: `file:${p}`,
      path: p,
      name,
      qualifiedName: name,
      kind: "function",
      exported: opts.exported ?? true,
      defaultExport: false,
      startLine: 1,
      startColumn: 1,
      endLine: 3,
      endColumn: 2,
      startOffset: 0,
      endOffset: 40,
      signatureHash: "a".repeat(64),
      bodyHash: "b".repeat(64),
    };
  }
  function edge(id: string, fromId: string, toId: string): DependencyEdge {
    return {
      id,
      fromId,
      toId,
      fromType: "symbol",
      toType: "symbol",
      kind: "symbol-reference",
      certainty: "confirmed",
      confidence: 0.95,
      resolved: true,
    };
  }
  function artifacts(
    files: FileNode[],
    symbols: SymbolNode[],
    edges: DependencyEdge[],
  ): AnalysisArtifacts {
    return {
      files,
      symbols,
      edges,
      gaps: [],
      stats: {
        fileCount: files.length,
        symbolCount: symbols.length,
        edgeCount: edges.length,
        fileEdgeCount: 0,
        symbolEdgeCount: 0,
        externalImports: 0,
        unresolvedImports: 0,
      },
      analyzerVersion: "0.1.0",
    };
  }

  const targetFinding: ImpactFinding = {
    id: "f-mono",
    targetType: "symbol",
    targetId: "symbol:src/t.ts#t@0:function",
    targetPath: "src/t.ts",
    classification: "direct",
    depth: 1,
    certainty: "confirmed",
    confidence: 0.95,
    seedId: "symbol:src/core.ts#core@0:function",
    evidencePath: ["e-seed"],
    evidenceRefs: ["ev-seed"],
  };

  function assess(head: AnalysisArtifacts) {
    const coreSym = symbol("src/core.ts", "core");
    const base = artifacts([file("src/core.ts")], [coreSym], []);
    const result = computeRiskAssessments({
      baseArtifacts: base,
      headArtifacts: head,
      changeSet: {
        id: "cs",
        baseSnapshotId: "b".repeat(64),
        headSnapshotId: "h".repeat(64),
        comparison: "direct",
        files: [],
        stats: {
          added: 0, deleted: 0, modified: 1, renamed: 0, copied: 0,
          typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 1, binary: 0,
          hunks: 1, unmappedLineRanges: 0,
        },
        gaps: [],
      },
      symbolChanges: [],
      findings: [targetFinding],
      testIntelligence: { testFiles: [], recommendations: [], testGaps: [], evidence: [], gaps: [] },
      coverage: { status: "not-provided", files: [], symbols: [], gaps: [] },
      history: undefined,
    });
    return result[0] as NonNullable<(typeof result)[number]>;
  }

  it("fan-in and reach contributions are monotonic in raw counts", () => {
    const logNorm = (raw: number, cap: number): number =>
      Math.min(1, Math.log1p(Math.min(raw, cap)) / Math.log1p(cap));
    const fanCounts = [0, 1, 9, 50, 500];
    const fanIns = fanCounts.map((n) => assess(synthGraph(n, 0)));
    fanCounts.forEach((n, i) => {
      const factor = fanIns[i]?.factors.find((f) => f.id === "fanIn");
      expect(factor?.rawValue).toBe(n);
      expect(factor?.normalized).toBeCloseTo(logNorm(n, 50), 12);
    });
    for (let i = 1; i < fanIns.length; i += 1) {
      const prev = fanIns[i - 1]?.factors.find((f) => f.id === "fanIn");
      const curr = fanIns[i]?.factors.find((f) => f.id === "fanIn");
      expect(curr?.contribution).toBeGreaterThanOrEqual(prev?.contribution ?? 0);
      if (fanCounts[i] !== undefined && fanCounts[i] as number <= 50) {
        expect(curr?.contribution).toBeGreaterThan(prev?.contribution ?? 0);
      }
      expect(fanIns[i]?.score).toBeGreaterThanOrEqual(fanIns[i - 1]?.score ?? 0);
    }
    expect(fanIns[fanIns.length - 1]?.factors.find((f) => f.id === "fanIn")?.normalized).toBe(1);

    const reachCounts = [0, 1, 10, 100, 600];
    const reaches = reachCounts.map((n) => assess(synthGraph(0, n)));
    reachCounts.forEach((n, i) => {
      const factor = reaches[i]?.factors.find((f) => f.id === "transitiveReach");
      expect(factor?.rawValue).toBe(n);
      expect(factor?.normalized).toBeCloseTo(logNorm(n, 500), 12);
    });
    for (let i = 1; i < reaches.length; i += 1) {
      const prev = reaches[i - 1]?.factors.find((f) => f.id === "transitiveReach");
      const curr = reaches[i]?.factors.find((f) => f.id === "transitiveReach");
      expect(curr?.contribution).toBeGreaterThanOrEqual(prev?.contribution ?? 0);
      if (reachCounts[i] !== undefined && (reachCounts[i] as number) <= 500) {
        expect(curr?.contribution).toBeGreaterThan(prev?.contribution ?? 0);
      }
      expect(reaches[i]?.score).toBeGreaterThanOrEqual(reaches[i - 1]?.score ?? 0);
    }
    expect(reaches[reaches.length - 1]?.factors.find((f) => f.id === "transitiveReach")?.normalized).toBe(1);
  });
});
