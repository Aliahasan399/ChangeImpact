import { describe, expect, it } from "vitest";
import { computeTestIntelligence } from "@changeimpact/engine";
import { rawPathFromBytes } from "@changeimpact/git-intel";
import type {
  AnalysisArtifacts,
  CommitHistory,
  DependencyEdge,
  FileNode,
  ImpactFinding,
  ScanManifest,
  ScannedFile,
  SymbolNode,
} from "@changeimpact/core";

/**
 * P4-1 mapping semantics (ADR-031 R9/R11): Tier 1 symbol/file, Tier 2
 * conventions, Tier 4 co-change, ranking/dedupe/cap, test-gap emission.
 */

function file(path: string, isTest = false): FileNode {
  return {
    id: `file:${path}`,
    path,
    language: "typescript",
    contentHash: "0".repeat(64),
    loc: 1,
    isTest,
  };
}

function symbol(path: string, name: string, startOffset = 0): SymbolNode {
  return {
    id: `symbol:${path}#${name}@${startOffset}:function`,
    fileId: `file:${path}`,
    path,
    name,
    qualifiedName: name,
    kind: "function",
    exported: true,
    defaultExport: false,
    startLine: 1,
    startColumn: 1,
    endLine: 3,
    endColumn: 2,
    startOffset,
    endOffset: 40,
    signatureHash: "a".repeat(64),
    bodyHash: "b".repeat(64),
  };
}

function edge(
  id: string,
  fromId: string,
  toId: string,
  kind: DependencyEdge["kind"] = "call",
): DependencyEdge {
  return {
    id,
    fromId,
    toId,
    fromType: fromId.startsWith("symbol:") ? "symbol" : "file",
    toType: toId.startsWith("symbol:") ? "symbol" : "file",
    kind,
    certainty: "confirmed",
    confidence: 0.95,
    resolved: true,
  };
}

function manifest(files: Record<string, string>): ScanManifest {
  const scanned: ScannedFile[] = Object.entries(files).map(([path, content]) => ({
    path,
    language: "typescript",
    role: "source",
    isTest: false,
    size: content.length,
    contentHash: "0".repeat(64),
    content,
  }));
  return { root: "/", files: scanned, gaps: [], scannerVersion: "0.1.0" };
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

function finding(overrides: Partial<ImpactFinding> = {}): ImpactFinding {
  return {
    id: "finding-1",
    targetType: "symbol",
    targetId: "symbol:src/util.ts#util@0:function",
    targetPath: "src/util.ts",
    classification: "direct",
    depth: 1,
    certainty: "confirmed",
    confidence: 0.95,
    seedId: "file:src/core.ts",
    evidencePath: ["e-seed"],
    evidenceRefs: ["ev-seed"],
    ...overrides,
  };
}

function historyOf(commits: string[][]): CommitHistory {
  return {
    shallow: false,
    commits: commits.map((paths, i) => ({
      oid: String(i).repeat(40),
      paths: paths.map((p) => rawPathFromBytes(Buffer.from(p, "utf8"), 8192)),
    })),
  };
}

const UTIL = "export function util(): number {\n  return 1;\n}\n";

describe("computeTestIntelligence", () => {
  it("maps Tier 1 symbol references as strong (no test gap)", () => {
    const util = symbol("src/util.ts", "util");
    const testSym = symbol("src/util.test.ts", "testValue");
    const arts = artifacts(
      [file("src/util.ts"), file("src/util.test.ts", true)],
      [util, testSym],
      [edge("e-call", testSym.id, util.id)],
    );
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "import { util } from \"./util.js\";\nexport const testValue = util();\n",
    });
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [finding()],
      history: historyOf([]),
    });
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]).toMatchObject({
      tier: 1,
      basis: "symbol-reference",
      certainty: "confirmed",
      testPath: "src/util.test.ts",
    });
    expect(result.recommendations[0]?.evidenceRefs).toHaveLength(1);
    expect(result.testGaps).toEqual([]);
  });

  it("maps Tier 1 file-only imports as weak with a weak-mapping test gap", () => {
    const util = symbol("src/util.ts", "util");
    const arts = artifacts(
      [file("src/util.ts"), file("src/util.test.ts", true)],
      [util],
      [edge("e-imp", "file:src/util.test.ts", "file:src/util.ts", "import")],
    );
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "import \"./util.js\";\n",
    });
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [finding()],
      history: historyOf([]),
    });
    // File-level Tier 1 beats Tier 2 for the same test (dedupe by tier).
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]).toMatchObject({ tier: 1, basis: "file-import" });
    expect(result.testGaps).toEqual([
      expect.objectContaining({ reason: "weak-mapping-only", coverageState: "not-provided" }),
    ]);
  });

  it("maps Tier 2 path conventions deterministically", () => {
    const service = symbol("src/service.ts", "service");
    const arts = artifacts(
      [file("src/service.ts"), file("src/service.test.ts", true), file("tests/service.spec.ts", true)],
      [service],
      [],
    );
    const man = manifest({
      "src/service.ts": "export function service(): void {}\n",
      "src/service.test.ts": "export const t = 1;\n",
      "tests/service.spec.ts": "export const t = 2;\n",
    });
    const target = finding({
      id: "finding-svc",
      targetType: "file",
      targetId: "file:src/service.ts",
      targetPath: "src/service.ts",
    });
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [target],
      history: historyOf([]),
    });
    expect(result.recommendations.map((r) => r.testPath)).toEqual([
      "src/service.test.ts",
      "tests/service.spec.ts",
    ]);
    expect(result.recommendations.every((r) => r.tier === 2 && r.certainty === "inferred")).toBe(true);
  });

  it("maps Tier 4 co-change only at count >= 2, never upgraded", () => {
    const mid = symbol("src/mid.ts", "mid");
    const arts = artifacts(
      [file("src/mid.ts"), file("tests/cochange.test.ts", true)],
      [mid],
      [],
    );
    const man = manifest({
      "src/mid.ts": "export function mid(): void {}\n",
      "tests/cochange.test.ts": "export const marker = 1;\n",
    });
    const target = finding({
      id: "finding-mid",
      targetType: "file",
      targetId: "file:src/mid.ts",
      targetPath: "src/mid.ts",
      classification: "transitive",
      depth: 2,
    });
    const twice = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [target],
      history: historyOf([
        ["src/mid.ts", "tests/cochange.test.ts"],
        ["src/mid.ts", "tests/cochange.test.ts", "src/other.ts"],
      ]),
    });
    expect(twice.recommendations).toEqual([
      expect.objectContaining({
        tier: 4,
        basis: "cochange",
        certainty: "inferred",
        confidence: 0.4,
        cochangeCount: 2,
      }),
    ]);
    expect(twice.testGaps[0]?.reason).toBe("weak-mapping-only");

    const once = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [target],
      history: historyOf([["src/mid.ts", "tests/cochange.test.ts"]]),
    });
    expect(once.recommendations).toEqual([]);
    expect(once.testGaps[0]?.reason).toBe("no-mapping");
  });

  it("caps recommendations per finding with a gap-limit gap", () => {
    const util = symbol("src/util.ts", "util");
    const arts = artifacts(
      [file("src/util.ts"), file("src/util.test.ts", true), file("tests/util.test.ts", true)],
      [util],
      [],
    );
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "export const a = 1;\n",
      "tests/util.test.ts": "export const b = 2;\n",
    });
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [finding()],
      history: historyOf([]),
      options: { maxRecommendationsPerFinding: 1 },
    });
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0]?.testPath).toBe("src/util.test.ts");
    expect(result.gaps).toEqual([
      expect.objectContaining({ code: "gap-limit", detail: "recommendation-cap", count: 1 }),
    ]);
  });

  it("excludes inferred and test-only findings from recommendations and gaps", () => {
    const util = symbol("src/util.ts", "util");
    const testSym = symbol("src/util.test.ts", "testValue");
    const arts = artifacts(
      [file("src/util.ts"), file("src/util.test.ts", true)],
      [util, testSym],
      [edge("e-call", testSym.id, util.id)],
    );
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "export const testValue = 1;\n",
    });
    const inferred = finding({ id: "finding-inferred", certainty: "inferred" });
    const testOnly = finding({
      id: "finding-test",
      classification: "test-only",
      targetPath: "src/util.test.ts",
    });
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [inferred, testOnly],
      history: historyOf([]),
    });
    expect(result.recommendations).toEqual([]);
    expect(result.testGaps).toEqual([]);
  });

  it("reports history-unavailable and history-shallow gaps", () => {
    const util = symbol("src/util.ts", "util");
    const arts = artifacts([file("src/util.ts")], [util], []);
    const man = manifest({ "src/util.ts": UTIL });
    const noHistory = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [finding()],
    });
    expect(noHistory.gaps).toEqual([
      expect.objectContaining({ code: "history-unavailable" }),
    ]);
    const shallow = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [finding()],
      history: { commits: [], shallow: true },
    });
    expect(shallow.gaps).toEqual([
      expect.objectContaining({ code: "history-shallow" }),
    ]);
  });

  it("treats inferred symbol-level Tier 1 as weak, unknown as no mapping", () => {
    const util = symbol("src/util.ts", "util");
    const testSym = symbol("src/util.test.ts", "testValue");
    const inferredEdge: DependencyEdge = {
      ...edge("e-inf", testSym.id, util.id),
      certainty: "inferred",
      confidence: 0.5,
    };
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "export const testValue = 1;\n",
    });
    const inferredResult = computeTestIntelligence({
      artifacts: artifacts(
        [file("src/util.ts"), file("src/util.test.ts", true)],
        [util, testSym],
        [inferredEdge],
      ),
      manifest: man,
      findings: [finding()],
      history: historyOf([]),
    });
    expect(inferredResult.recommendations).toEqual([
      expect.objectContaining({ tier: 1, basis: "symbol-reference", certainty: "inferred" }),
    ]);
    expect(inferredResult.testGaps).toEqual([
      expect.objectContaining({ reason: "weak-mapping-only" }),
    ]);

    const unknownEdge: DependencyEdge = {
      ...edge("e-unk", testSym.id, util.id),
      certainty: "unknown",
      confidence: 0,
      resolved: false,
    };
    const unknownResult = computeTestIntelligence({
      artifacts: artifacts(
        [file("src/util.ts"), file("src/util.test.ts", true)],
        [util, testSym],
        [unknownEdge],
      ),
      manifest: man,
      findings: [finding()],
      history: historyOf([]),
    });
    // Unknown Tier 1 edge is ignored entirely; the Tier 2 path
    // convention for the same test file still applies (weak).
    expect(unknownResult.recommendations).toEqual([
      expect.objectContaining({ tier: 2, basis: "path-convention" }),
    ]);
    expect(unknownResult.testGaps).toEqual([
      expect.objectContaining({ reason: "weak-mapping-only" }),
    ]);
  });

  it("uses the provided shallow window as-is (boundary excluded upstream)", () => {
    const mid = symbol("src/mid.ts", "mid");
    const arts = artifacts(
      [file("src/mid.ts"), file("tests/cochange.test.ts", true)],
      [mid],
      [],
    );
    const man = manifest({
      "src/mid.ts": "export function mid(): void {}\n",
      "tests/cochange.test.ts": "export const marker = 1;\n",
    });
    const target = finding({
      id: "finding-mid",
      targetType: "file",
      targetId: "file:src/mid.ts",
      targetPath: "src/mid.ts",
      classification: "transitive",
      depth: 2,
    });
    // git-intel already excluded the grafted boundary commit; the engine
    // counts the provided window as-is (2 genuine co-changes → Tier 4)
    // and surfaces the shallow gap.
    const history: CommitHistory = {
      shallow: true,
      commits: historyOf([
        ["src/mid.ts", "tests/cochange.test.ts"],
        ["src/mid.ts", "tests/cochange.test.ts"],
      ]).commits,
    };
    const result = computeTestIntelligence({
      artifacts: arts,
      manifest: man,
      findings: [target],
      history,
    });
    expect(result.recommendations).toEqual([
      expect.objectContaining({ tier: 4, cochangeCount: 2 }),
    ]);
    expect(result.gaps).toEqual([
      expect.objectContaining({ code: "history-shallow" }),
    ]);
  });

  it("is deterministic under edge/file permutation", () => {
    const util = symbol("src/util.ts", "util");
    const testSym = symbol("src/util.test.ts", "testValue");
    const edges = [edge("e-call", testSym.id, util.id)];
    const man = manifest({
      "src/util.ts": UTIL,
      "src/util.test.ts": "export const testValue = 1;\n",
    });
    const first = computeTestIntelligence({
      artifacts: artifacts([file("src/util.ts"), file("src/util.test.ts", true)], [util, testSym], edges),
      manifest: man,
      findings: [finding()],
      history: historyOf([["src/util.ts", "src/util.test.ts"]]),
    });
    const second = computeTestIntelligence({
      artifacts: artifacts([file("src/util.test.ts", true), file("src/util.ts")], [testSym, util], [...edges].reverse()),
      manifest: man,
      findings: [finding()],
      history: historyOf([["src/util.ts", "src/util.test.ts"]]),
    });
    expect(second).toEqual(first);
  });
});
