import { describe, expect, it } from "vitest";
import {
  buildImpactReport,
  parseImpactReport,
  stringifyImpactReport,
  type ImpactReportBuildInput,
} from "@changeimpact/report";
import type {
  GitChangeSet,
  ImpactResult,
  Snapshot,
} from "@changeimpact/core";

/**
 * M3-3 impact builder: deterministic projection, merged change-centric
 * gaps (change-set + mapping + traversal), counts and partial flag.
 */

const hex40 = "1".repeat(40);
const repoId = "b".repeat(64);

function snapshot(id: string): Snapshot {
  return {
    id,
    repositoryId: repoId,
    kind: "commit",
    commitSha: hex40,
    dirty: false,
    includeUntracked: false,
    treeDigest: "a".repeat(64),
    tree: [],
    gaps: [],
  };
}

function impactResult(): ImpactResult {
  return {
    findings: [
      {
        id: "f2",
        targetType: "file",
        targetId: "file:src/b.ts",
        targetPath: "src/b.ts",
        classification: "transitive",
        depth: 2,
        certainty: "confirmed",
        confidence: 0.8,
        seedId: "file:src/seed.ts",
        evidencePath: ["e2", "e1"],
        evidenceRefs: ["ev2", "ev1"],
      },
      {
        id: "f1",
        targetType: "symbol",
        targetId: "symbol:src/a.ts#fn@0:function",
        targetPath: "src/a.ts",
        classification: "direct",
        depth: 1,
        certainty: "probable",
        confidence: 0.85,
        seedId: "file:src/seed.ts",
        evidencePath: ["e1"],
        evidenceRefs: ["ev1"],
      },
    ],
    evidence: [
      { id: "ev2", kind: "import-specifier", filePath: "src/b.ts", edgeId: "e2", certainty: "confirmed", confidence: 0.8, specifier: "./a.js" },
      { id: "ev1", kind: "call-expression", filePath: "src/a.ts", edgeId: "e1", certainty: "probable", confidence: 0.85 },
    ],
    gaps: [{ code: "traversal-truncated", detail: "max-depth", count: 1 }],
    stats: { seedCount: 1, visitedNodes: 3, findingCount: 2, partial: true },
  };
}

function input(overrides: Partial<ImpactReportBuildInput> = {}): ImpactReportBuildInput {
  const baseSnapshot = snapshot("a".repeat(64));
  const headSnapshot = snapshot("c".repeat(64));
  const changeSet: GitChangeSet = {
    id: "cs-1",
    baseSnapshotId: baseSnapshot.id,
    headSnapshotId: headSnapshot.id,
    comparison: "direct",
    files: [],
    stats: {
      added: 0, deleted: 0, modified: 0, renamed: 0, copied: 0,
      typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 0, binary: 0,
      hunks: 0, unmappedLineRanges: 0,
    },
    gaps: [{ code: "binary-diff", detail: "binary-marker", count: 1, filePath: "src/b.ts" }],
  };
  return {
    analysisId: "d".repeat(64),
    baseSnapshot,
    headSnapshot,
    effectiveBaseOid: hex40,
    headOid: hex40,
    gitVersion: "git version 2.55.0",
    comparison: "direct",
    effectiveLimits: {
      maxFileBytes: 2097152,
      maxBlobBytes: 2097152,
      maxGaps: 500,
      maxSymbolMatchesPerHunk: 16,
      maxRenameCandidates: 8,
    },
    changeSet,
    symbolChanges: [],
    symbolMappingGaps: [
      { code: "binary-diff", detail: "binary-marker", count: 1, filePath: "src/b.ts" },
    ],
    impact: impactResult(),
    testIntelligence: { testFiles: [], recommendations: [], testGaps: [], evidence: [], gaps: [] },
    riskAssessments: [],
    coverage: { status: "not-provided", files: [], symbols: [], gaps: [] },
    ...overrides,
  };
}

describe("buildImpactReport", () => {
  it("produces a schema-valid deterministic report with merged gaps", () => {
    const report = buildImpactReport(input());
    expect(report.schemaVersion).toBe("1.1");
    expect(report.scan).toMatchObject({
      recommendationCount: 0,
      testGapCount: 0,
      riskAssessmentCount: 0,
      riskModelMode: "none",
      coverageStatus: "not-provided",
    });
    expect(parseImpactReport(report)).toEqual(report);
    expect(report.tool.phase).toBe("impact-analysis");
    expect(report.scan).toMatchObject({
      findingCount: 2,
      evidenceCount: 2,
      gapCount: 2,
      seedCount: 1,
      visitedNodes: 3,
      partial: true,
    });
    // Findings sorted by target path; evidence by id.
    expect(report.findings.map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(report.evidence.map((e) => e.id)).toEqual(["ev1", "ev2"]);
    // Duplicate binary-diff collapsed; traversal gap retained; sorted by code.
    expect(report.gaps.map((g) => g.code)).toEqual([
      "binary-diff",
      "traversal-truncated",
    ]);
    const serialized = stringifyImpactReport(report);
    expect(serialized).not.toContain("\"risk\"");
    expect(serialized).toContain("transitive");
  });

  it("is byte-deterministic under input permutation", () => {
    const base = input();
    const permuted = input({
      impact: {
        ...base.impact,
        findings: [...base.impact.findings].reverse(),
        evidence: [...base.impact.evidence].reverse(),
      },
    });
    expect(stringifyImpactReport(buildImpactReport(permuted))).toBe(
      stringifyImpactReport(buildImpactReport(input())),
    );
  });

  it("rejects report paths that escape the repository", () => {
    const escaping = impactResult();
    escaping.findings[0] = { ...escaping.findings[0]!, targetPath: "../outside.ts" };
    expect(() => buildImpactReport(input({ impact: escaping }))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );

    const absolute = impactResult();
    absolute.evidence[0] = { ...absolute.evidence[0]!, filePath: "/etc/passwd" };
    expect(() => buildImpactReport(input({ impact: absolute }))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
  });

  it("rejects mismatched repository or snapshot identities", () => {
    const good = input();
    expect(() =>
      buildImpactReport({
        ...good,
        headSnapshot: { ...good.headSnapshot, repositoryId: "e".repeat(64) },
      }),
    ).toThrow(expect.objectContaining({ code: "E_REPO_INVALID" }));
  });
});
