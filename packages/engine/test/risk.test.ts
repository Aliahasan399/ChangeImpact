import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeRiskAssessments,
  runChangeAnalysis,
  severityForSymbolChange,
  RISK_MODEL_VERSION,
} from "@changeimpact/engine";
import { rawPathFromBytes } from "@changeimpact/git-intel";
import type {
  AnalysisArtifacts,
  CommitHistory,
  CoverageResult,
  DependencyEdge,
  FileNode,
  GitChangeSet,
  ImpactFinding,
  SymbolChange,
  SymbolNode,
  TestIntelligenceResult,
} from "@changeimpact/core";

/**
 * P4-3 risk arithmetic (ADR-031 R1–R3/R5/R9–R11): hand-computed golden
 * scores, clamping, reduced model, severity matrix, eligibility,
 * evidence presence, determinism, irrelevant-input stability.
 */

function file(path: string): FileNode {
  return {
    id: `file:${path}`,
    path,
    language: "typescript",
    contentHash: "0".repeat(64),
    loc: 1,
    isTest: false,
  };
}

function symbol(
  path: string,
  name: string,
  opts: { exported?: boolean; defaultExport?: boolean } = {},
): SymbolNode {
  return {
    id: `symbol:${path}#${name}@0:function`,
    fileId: `file:${path}`,
    path,
    name,
    qualifiedName: name,
    kind: "function",
    exported: opts.exported ?? true,
    defaultExport: opts.defaultExport ?? false,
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
    fromType: fromId.startsWith("symbol:") ? "symbol" : "file",
    toType: toId.startsWith("symbol:") ? "symbol" : "file",
    kind: "call",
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

const EMPTY_TI: TestIntelligenceResult = {
  testFiles: [],
  recommendations: [],
  testGaps: [],
  evidence: [],
  gaps: [],
};

const NOT_PROVIDED: CoverageResult = {
  status: "not-provided",
  files: [],
  symbols: [],
  gaps: [],
};

function changeSet(): GitChangeSet {
  return {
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
  };
}

function finding(overrides: Partial<ImpactFinding> = {}): ImpactFinding {
  return {
    id: "finding-1",
    targetType: "symbol",
    targetId: "symbol:src/service.ts#service@0:function",
    targetPath: "src/service.ts",
    classification: "direct",
    depth: 1,
    certainty: "confirmed",
    confidence: 0.95,
    seedId: "symbol:src/core.ts#core@0:function",
    evidencePath: ["e-seed"],
    evidenceRefs: ["ev-seed"],
    ...overrides,
  };
}

function historyFor(path: string, times: number): CommitHistory {
  return {
    shallow: false,
    commits: Array.from({ length: times }, (_, i) => ({
      oid: String(i).padStart(40, "0"),
      paths: [rawPathFromBytes(Buffer.from(path, "utf8"), 8192)],
    })),
  };
}

/** Graph: service has 9 direct dependents, each with 10 more (reach 99). */
function fanInReachGraph(): {
  head: AnalysisArtifacts;
  service: SymbolNode;
} {
  const files: FileNode[] = [file("src/core.ts"), file("src/service.ts")];
  const symbols: SymbolNode[] = [
    symbol("src/core.ts", "core"),
    symbol("src/service.ts", "service"),
  ];
  const edges: DependencyEdge[] = [];
  const service = symbols[1] as SymbolNode;
  let counter = 0;
  for (let d = 0; d < 9; d += 1) {
    const dep = symbol("src/service.ts", `dep${d}`, { exported: false });
    symbols.push(dep);
    edges.push(edge(`e${counter++}`, dep.id, service.id));
    for (let g = 0; g < 10; g += 1) {
      const leaf = symbol("src/service.ts", `leaf${d}_${g}`, { exported: false });
      symbols.push(leaf);
      edges.push(edge(`e${counter++}`, leaf.id, dep.id));
    }
  }
  return { head: artifacts(files, symbols, edges), service };
}

const logNorm = (raw: number, cap: number): number =>
  Math.min(1, Math.log1p(Math.min(raw, cap)) / Math.log1p(cap));

describe("severity matrix", () => {
  const base = symbol("src/a.ts", "f", { exported: true });
  const headExp = symbol("src/a.ts", "f", { exported: true });
  const headInternal = symbol("src/a.ts", "f", { exported: false });
  const mk = (kind: SymbolChange["kind"]): SymbolChange => ({
    id: `sc-${kind}`,
    changeId: "fc",
    targetPath: { display: "src/a.ts", rawBase64: "", rawDigest: "0".repeat(64) },
    kind,
    certainty: "confirmed",
    confidenceBasis: "test",
  });

  it("covers kind × exported matrix incl. defaultExport direction", () => {
    expect(severityForSymbolChange(mk("symbol-deleted"), base, undefined)).toBe(1.0);
    expect(severityForSymbolChange(mk("symbol-deleted"), headInternal, undefined)).toBe(0.6);
    expect(severityForSymbolChange(mk("signature-changed"), base, headExp)).toBe(0.9);
    expect(severityForSymbolChange(mk("signature-changed"), base, headInternal)).toBe(0.6);
    expect(severityForSymbolChange(mk("export-changed"), base, headInternal)).toBe(0.85);
    expect(severityForSymbolChange(mk("export-changed"), headInternal, headExp)).toBe(0.5);
    expect(severityForSymbolChange(mk("body-changed"), base, headExp)).toBe(0.5);
    expect(severityForSymbolChange(mk("body-changed"), base, headInternal)).toBe(0.3);
    expect(severityForSymbolChange(mk("comment-only"), base, headExp)).toBe(0.05);
    expect(severityForSymbolChange(mk("symbol-added"), undefined, headExp)).toBe(0.25);
    expect(severityForSymbolChange(mk("symbol-added"), undefined, headInternal)).toBe(0.1);
    expect(severityForSymbolChange(mk("file-level"), undefined, undefined)).toBe(0.3);
    // defaultExport gain/lose while exported stays true.
    const gained = severityForSymbolChange(
      mk("export-changed"),
      symbol("src/a.ts", "f", { exported: true, defaultExport: false }),
      symbol("src/a.ts", "f", { exported: true, defaultExport: true }),
    );
    const lost = severityForSymbolChange(
      mk("export-changed"),
      symbol("src/a.ts", "f", { exported: true, defaultExport: true }),
      symbol("src/a.ts", "f", { exported: true, defaultExport: false }),
    );
    expect(gained).toBe(0.5);
    expect(lost).toBe(0.85);
  });
});

describe("computeRiskAssessments arithmetic", () => {
  it("matches a hand-computed full-model golden", () => {
    const { head, service } = fanInReachGraph();
    const coreSym = symbol("src/core.ts", "core");
    const baseArts = artifacts([file("src/core.ts"), file("src/service.ts")], [coreSym, service], []);
    const symbolChanges: SymbolChange[] = [
      {
        id: "sc-core-body",
        changeId: "fc-core",
        targetPath: { display: "src/core.ts", rawBase64: "", rawDigest: "0".repeat(64) },
        oldSymbolId: coreSym.id,
        newSymbolId: coreSym.id,
        kind: "body-changed",
        certainty: "confirmed",
        confidenceBasis: "signature-hash",
      },
    ];
    const result = computeRiskAssessments({
      baseArtifacts: baseArts,
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges,
      findings: [finding()],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/service.ts", 19),
    });
    expect(result).toHaveLength(1);
    const assessment = result[0] as (typeof result)[number];
    const expected =
      0.28 * 0.5 +
      0.22 * logNorm(9, 50) +
      0.18 * logNorm(99, 500) +
      0.17 * 1 +
      0.1 * 0 +
      0.05 * logNorm(19, 20);
    expect(assessment.modelVersion).toBe(RISK_MODEL_VERSION);
    expect(assessment.mode).toBe("full");
    expect(assessment.score).toBe(Math.round(100 * expected));
    expect(assessment.factors.map((f) => f.id)).toEqual([
      "changeSeverity",
      "fanIn",
      "transitiveReach",
      "testGap",
      "publicSurface",
      "historicalChurn",
    ]);
    const fanIn = assessment.factors.find((f) => f.id === "fanIn");
    expect(fanIn).toMatchObject({ rawValue: 9 });
    expect(fanIn?.normalized).toBeCloseTo(logNorm(9, 50), 10);
    const reach = assessment.factors.find((f) => f.id === "transitiveReach");
    expect(reach?.rawValue).toBe(99);
    // Invariants: every assessment has evidence; contributions sum to score.
    const allEvidence = assessment.factors.flatMap((f) => f.evidenceIds);
    expect(allEvidence.length).toBeGreaterThan(0);
    const contribSum = assessment.factors.reduce((s, f) => s + f.contribution, 0);
    expect(Math.abs(contribSum * 100 - assessment.score)).toBeLessThanOrEqual(1);
    const weightSum = assessment.factors.reduce((s, f) => s + f.weight, 0);
    expect(Math.abs(weightSum - 1)).toBeLessThan(0.001);
  });

  it("clamps normalized factors at 1.0 above caps", () => {
    const service = symbol("src/service.ts", "service");
    const symbols: SymbolNode[] = [service];
    const edges: DependencyEdge[] = [];
    for (let i = 0; i < 300; i += 1) {
      const dep = symbol("src/service.ts", `d${i}`, { exported: false });
      symbols.push(dep);
      edges.push(edge(`e${i}`, dep.id, service.id));
    }
    const head = artifacts([file("src/service.ts"), file("src/core.ts")], symbols, edges);
    const coreSym = symbol("src/core.ts", "core");
    const result = computeRiskAssessments({
      baseArtifacts: artifacts([file("src/core.ts")], [coreSym], []),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [
        {
          id: "sc-core",
          changeId: "fc",
          targetPath: { display: "src/core.ts", rawBase64: "", rawDigest: "0".repeat(64) },
          newSymbolId: coreSym.id,
          kind: "body-changed",
          certainty: "confirmed",
          confidenceBasis: "signature-hash",
        },
      ],
      findings: [finding()],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/service.ts", 3),
    });
    const fanIn = result[0]?.factors.find((f) => f.id === "fanIn");
    expect(fanIn?.rawValue).toBe(300);
    expect(fanIn?.normalized).toBe(1);
    expect(result[0]?.score).toBeLessThanOrEqual(100);
  });

  it("uses the reduced model without history and keeps public surface independent", () => {
    const service = symbol("src/service.ts", "service");
    const coreSym = symbol("src/core.ts", "core");
    const head = artifacts([file("src/service.ts"), file("src/core.ts")], [service, coreSym], []);
    const result = computeRiskAssessments({
      baseArtifacts: artifacts([file("src/core.ts")], [coreSym], []),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [
        {
          id: "sc-core-sig",
          changeId: "fc",
          targetPath: { display: "src/core.ts", rawBase64: "", rawDigest: "0".repeat(64) },
          newSymbolId: coreSym.id,
          kind: "signature-changed",
          certainty: "confirmed",
          confidenceBasis: "body-hash",
        },
      ],
      findings: [finding({ classification: "public-surface" })],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: undefined,
    });
    const assessment = result[0] as (typeof result)[number];
    expect(assessment.mode).toBe("reduced");
    expect(assessment.factors.map((f) => f.id)).not.toContain("historicalChurn");
    // severity .9, fanIn 0, reach 0, testGap 1, public 1; weights /0.95.
    const expected = Math.round((100 * (0.28 * 0.9 + 0.17 + 0.1)) / 0.95);
    expect(assessment.score).toBe(expected);
    expect(assessment.band).toBe(expected >= 50 ? "high" : "medium");
    const pub = assessment.factors.find((f) => f.id === "publicSurface");
    expect(pub?.normalized).toBe(1);
    const weights = assessment.factors.reduce((s, f) => s + f.weight, 0);
    expect(Math.abs(weights - 1)).toBeLessThan(0.001);
  });

  it("scores testGap strong/weak/none from mappings and coverage", () => {
    const service = symbol("src/service.ts", "service");
    const coreSym = symbol("src/core.ts", "core");
    const head = artifacts([file("src/service.ts"), file("src/core.ts")], [service, coreSym], []);
    const base = {
      baseArtifacts: artifacts([file("src/core.ts")], [coreSym], []),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [] as SymbolChange[],
      findings: [finding()],
      coverage: NOT_PROVIDED,
      history: historyFor("src/service.ts", 1),
    };
    const strongTI: TestIntelligenceResult = {
      ...EMPTY_TI,
      recommendations: [
        {
          id: "r1",
          findingId: "finding-1",
          targetType: "symbol",
          targetId: service.id,
          targetPath: "src/service.ts",
          testFileId: "file:src/service.test.ts",
          testPath: "src/service.test.ts",
          tier: 1,
          basis: "symbol-reference",
          certainty: "confirmed",
          confidence: 0.95,
          graphDistance: 1,
          evidenceRefs: ["ev1"],
        },
      ],
    };
    const strong = computeRiskAssessments({ ...base, testIntelligence: strongTI });
    expect(strong[0]?.factors.find((f) => f.id === "testGap")?.normalized).toBe(0);

    const weakTI: TestIntelligenceResult = {
      ...EMPTY_TI,
      recommendations: [{ ...strongTI.recommendations[0]!, id: "r2", tier: 2, basis: "path-convention", certainty: "inferred", confidence: 0.7 }],
    };
    const weak = computeRiskAssessments({ ...base, testIntelligence: weakTI });
    expect(weak[0]?.factors.find((f) => f.id === "testGap")?.normalized).toBe(0.5);

    const covered: CoverageResult = {
      status: "valid",
      format: "istanbul",
      artifactDigest: "0".repeat(64),
      files: [],
      symbols: [
        { symbolId: service.id, path: "src/service.ts", fraction: 0.8, state: "partially-mapped", provenance: "runtime-observed" },
      ],
      gaps: [],
    };
    const covWeak = computeRiskAssessments({ ...base, testIntelligence: EMPTY_TI, coverage: covered });
    expect(covWeak[0]?.factors.find((f) => f.id === "testGap")?.normalized).toBe(0.5);

    const stale = computeRiskAssessments({
      ...base,
      testIntelligence: EMPTY_TI,
      coverage: {
        ...covered,
        symbols: [{ ...covered.symbols[0]!, fraction: null, state: "stale" }],
      },
    });
    expect(stale[0]?.factors.find((f) => f.id === "testGap")?.normalized).toBe(1);
  });

  it("assesses only eligible findings, deterministically and stably", () => {
    const service = symbol("src/service.ts", "service");
    const coreSym = symbol("src/core.ts", "core");
    const head = artifacts([file("src/service.ts"), file("src/core.ts")], [service, coreSym], []);
    const input = {
      baseArtifacts: artifacts([file("src/core.ts")], [coreSym], []),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [] as SymbolChange[],
      findings: [
        finding({ id: "ok" }),
        finding({ id: "inf", certainty: "inferred" }),
        finding({ id: "tst", classification: "test-only" }),
        finding({ id: "unk", classification: "unknown", certainty: "unknown" }),
      ],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/service.ts", 2),
    };
    const result = computeRiskAssessments(input);
    expect(result.map((r) => r.findingId)).toEqual(["ok"]);

    // Irrelevant additions (unrelated file/symbol) do not change scores.
    const withNoise = computeRiskAssessments({
      ...input,
      headArtifacts: artifacts(
        [...head.files, file("src/unrelated.ts")],
        [...head.symbols, symbol("src/unrelated.ts", "wontmatter")],
        head.edges,
      ),
    });
    expect(withNoise).toEqual(result);

    const hashOf = (s: string): string => createHash("sha256").update(s).digest("hex");
    expect(hashOf(JSON.stringify(withNoise))).toBe(hashOf(JSON.stringify(result)));
  });
});

describe("review regressions (churn-zero, budget, file seeds, bands)", () => {
  const coreSym = symbol("src/core.ts", "core");
  const baseArts = (): AnalysisArtifacts =>
    artifacts([file("src/core.ts")], [coreSym], []);

  it("keeps churn present at raw 0 when history is available but untouched", () => {
    const service = symbol("src/service.ts", "service");
    const head = artifacts([file("src/service.ts"), file("src/core.ts")], [service, coreSym], []);
    const result = computeRiskAssessments({
      baseArtifacts: baseArts(),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [],
      findings: [finding()],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/other.ts", 5),
    });
    expect(result[0]?.mode).toBe("full");
    expect(result[0]?.factors.find((f) => f.id === "historicalChurn")).toMatchObject({
      rawValue: 0,
      normalized: 0,
    });
  });

  it("never caches partial reach after budget exhaustion", () => {
    const t = symbol("src/t.ts", "t");
    const chain = ["a", "b", "c", "d"].map((n) => symbol("src/t.ts", n, { exported: false }));
    const edges: DependencyEdge[] = [
      edge("e1", (chain[0] as SymbolNode).id, t.id),
      edge("e2", (chain[1] as SymbolNode).id, (chain[0] as SymbolNode).id),
      edge("e3", (chain[2] as SymbolNode).id, (chain[1] as SymbolNode).id),
      edge("e4", (chain[3] as SymbolNode).id, (chain[2] as SymbolNode).id),
    ];
    const head = artifacts(
      [file("src/t.ts"), file("src/core.ts")],
      [t, ...chain, coreSym],
      edges,
    );
    const target = (id: string): ImpactFinding =>
      finding({ id, targetType: "symbol", targetId: t.id, targetPath: "src/t.ts" });
    const result = computeRiskAssessments({
      baseArtifacts: baseArts(),
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [],
      findings: [target("f-a"), target("f-b")],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/t.ts", 1),
      options: { maxTraversalNodes: 2 },
    });
    expect(result).toHaveLength(2);
    for (const assessment of result) {
      expect(assessment.mode).toBe("reduced");
      expect(assessment.factors.map((f) => f.id)).not.toContain("transitiveReach");
    }
  });

  it("resolves file-seed severity: added fallback, deleted-exported max, file-level precedence", () => {
    const service = symbol("src/service.ts", "service");
    const head = artifacts(
      [file("src/service.ts"), file("src/new.ts"), file("src/core.ts")],
      [service, coreSym],
      [],
    );
    const base = baseArts();
    const fileFinding = (id: string, seedPath: string): ImpactFinding =>
      finding({
        id,
        targetType: "file",
        targetId: `file:${seedPath}`,
        targetPath: seedPath,
        seedId: `file:${seedPath}`,
      });

    // Added file, no symbol changes → 0.25 fallback.
    const csAdded = changeSet();
    csAdded.files = [
      {
        id: "fc-added",
        kind: "added",
        newPath: { display: "src/new.ts", rawBase64: "", rawDigest: "0".repeat(64) },
        modeChanged: false,
        binary: false,
        hunks: [],
        gaps: [],
      },
    ];
    const addedResult = computeRiskAssessments({
      baseArtifacts: base,
      headArtifacts: head,
      changeSet: csAdded,
      symbolChanges: [],
      findings: [fileFinding("f-added", "src/new.ts")],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/new.ts", 0),
    });
    expect(addedResult[0]?.factors.find((f) => f.id === "changeSeverity")?.rawValue).toBe(0.25);

    // Deleted exported symbol inside the seed file → matrix max 1.0.
    const deletedChange: SymbolChange = {
      id: "sc-del",
      changeId: "fc-mid",
      targetPath: { display: "src/service.ts", rawBase64: "", rawDigest: "0".repeat(64) },
      oldSymbolId: "symbol:src/service.ts#gone@0:function",
      kind: "symbol-deleted",
      certainty: "confirmed",
      confidenceBasis: "deleted-lines",
    };
    const baseWithGone = artifacts(
      [file("src/core.ts"), file("src/service.ts")],
      [coreSym, symbol("src/service.ts", "gone")],
      [],
    );
    const deletedResult = computeRiskAssessments({
      baseArtifacts: baseWithGone,
      headArtifacts: head,
      changeSet: changeSet(),
      symbolChanges: [deletedChange],
      findings: [fileFinding("f-del", "src/service.ts")],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/service.ts", 0),
    });
    expect(deletedResult[0]?.factors.find((f) => f.id === "changeSeverity")?.rawValue).toBe(1.0);

    // File-level symbol change beats the added-file fallback (0.3 > 0.25).
    const fileLevelChange: SymbolChange = {
      id: "sc-fl",
      changeId: "fc-added",
      targetPath: { display: "src/new.ts", rawBase64: "", rawDigest: "0".repeat(64) },
      kind: "file-level",
      certainty: "confirmed",
      confidenceBasis: "hunk-without-symbol-match",
    };
    const precedence = computeRiskAssessments({
      baseArtifacts: base,
      headArtifacts: head,
      changeSet: csAdded,
      symbolChanges: [fileLevelChange],
      findings: [fileFinding("f-added", "src/new.ts")],
      testIntelligence: EMPTY_TI,
      coverage: NOT_PROVIDED,
      history: historyFor("src/new.ts", 0),
    });
    expect(precedence[0]?.factors.find((f) => f.id === "changeSeverity")?.rawValue).toBe(0.3);
  });

  it("places band boundaries at 25 and 74/75 by construction", () => {
    const service = symbol("src/service.ts", "service");
    const sigInternal = computeRiskAssessments({
      baseArtifacts: baseArts(),
      headArtifacts: artifacts(
        [file("src/service.ts"), file("src/core.ts")],
        [service, symbol("src/core.ts", "core", { exported: false })],
        [],
      ),
      changeSet: changeSet(),
      symbolChanges: [
        {
          id: "sc-sig-int",
          changeId: "fc",
          targetPath: { display: "src/core.ts", rawBase64: "", rawDigest: "0".repeat(64) },
          newSymbolId: coreSym.id,
          oldSymbolId: coreSym.id,
          kind: "signature-changed",
          certainty: "confirmed",
          confidenceBasis: "body-hash",
        },
      ],
      findings: [finding()],
      testIntelligence: {
        ...EMPTY_TI,
        recommendations: [
          {
            id: "r-w",
            findingId: "finding-1",
            targetType: "symbol",
            targetId: service.id,
            targetPath: "src/service.ts",
            testFileId: "file:src/service.test.ts",
            testPath: "src/service.test.ts",
            tier: 2,
            basis: "path-convention",
            certainty: "inferred",
            confidence: 0.7,
            graphDistance: 1,
          },
        ],
      },
      coverage: NOT_PROVIDED,
      history: historyFor("src/other.ts", 1),
    });
    // internal signature .6*.28=.168 + weak testGap .5*.17=.085 → 25.3 → 25 medium.
    expect(sigInternal[0]?.score).toBe(25);
    expect(sigInternal[0]?.band).toBe("medium");
  });
});

describe("risk integration via runChangeAnalysis", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort.
      }
    }
  });

  function git(cwd: string, ...args: string[]): string {
    const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  it("assesses eligible findings end-to-end with strong Tier 1 testGap", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-risk-"));
    dirs.push(dir);
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    const write = (rel: string, content: string) => {
      const dest = path.join(dir, ...rel.split("/"));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    };
    write("src/util.ts", "export function util(): number {\n  return 1;\n}\n");
    write(
      "src/service.ts",
      "import { util } from \"./util.js\";\n\nexport function service(): number {\n  return util();\n}\n",
    );
    write(
      "src/service.test.ts",
      "import { describe, it, expect } from \"vitest\";\nimport { service } from \"./service.js\";\n\ndescribe(\"service\", () => {\n  it(\"works\", () => {\n    expect(service()).toBe(1);\n  });\n});\n",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    write("src/util.ts", "export function util(): number {\n  return 2;\n}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    const head = git(dir, "rev-parse", "HEAD");

    const result = await runChangeAnalysis({ root: dir, base, head, comparison: "direct" });
    expect(result.riskAssessments.length).toBeGreaterThan(0);
    for (const assessment of result.riskAssessments) {
      expect(assessment.modelVersion).toBe(RISK_MODEL_VERSION);
      expect(assessment.score).toBeGreaterThanOrEqual(0);
      expect(assessment.score).toBeLessThanOrEqual(100);
      const evidenceCount = assessment.factors.reduce((s, f) => s + f.evidenceIds.length, 0);
      expect(evidenceCount).toBeGreaterThan(0);
    }
    const serviceSymbol = result.riskAssessments.find((a) =>
      result.impact.findings.some(
        (f) => f.id === a.findingId && f.targetType === "symbol" && f.targetPath === "src/service.ts",
      ),
    );
    expect(serviceSymbol).toBeDefined();
    expect(serviceSymbol?.mode).toBe("full");
    expect(serviceSymbol?.factors.find((f) => f.id === "testGap")?.normalized).toBe(0);
    const severity = serviceSymbol?.factors.find((f) => f.id === "changeSeverity");
    // util body change on an exported symbol.
    expect(severity?.normalized).toBe(0.5);
  });
});
