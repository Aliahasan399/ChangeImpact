import { describe, expect, it } from "vitest";
import {
  buildChangeReport,
  buildImpactReport,
  escapeMarkdown,
  renderMarkdownReport,
  type ChangeReport,
  type ImpactReportV11,
} from "@changeimpact/report";
import type {
  GitChangeSet,
  ImpactResult,
  Snapshot,
  SymbolChange,
} from "@changeimpact/core";

/**
 * P4-4 Markdown renderer: required sections, deterministic bytes, and
 * injection-safe escaping of repository-controlled values.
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

const LIMITS = {
  maxFileBytes: 2097152,
  maxBlobBytes: 2097152,
  maxGaps: 500,
  maxSymbolMatchesPerHunk: 16,
  maxRenameCandidates: 8,
};

function changeSet(): GitChangeSet {
  return {
    id: "cs-1",
    baseSnapshotId: "a".repeat(64),
    headSnapshotId: "c".repeat(64),
    comparison: "direct",
    files: [],
    stats: {
      added: 0, deleted: 0, modified: 0, renamed: 0, copied: 0,
      typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 0, binary: 0,
      hunks: 0, unmappedLineRanges: 0,
    },
    gaps: [],
  };
}

function impactFixture(): ImpactResult {
  return {
    findings: [
      {
        id: "f1",
        targetType: "file",
        targetId: "file:src/evil`|pipe.ts",
        targetPath: "src/evil`|pipe.ts",
        classification: "direct",
        depth: 1,
        certainty: "confirmed",
        confidence: 0.95,
        seedId: "file:src/seed.ts",
        evidencePath: ["# injected heading"],
        evidenceRefs: ["ev1"],
      },
    ],
    evidence: [
      {
        id: "ev1",
        kind: "import-specifier",
        filePath: "src/evil`|pipe.ts",
        edgeId: "# injected heading",
        certainty: "confirmed",
        confidence: 0.95,
        specifier: "<script>alert(1)</script>",
      },
    ],
    gaps: [],
    stats: { seedCount: 1, visitedNodes: 2, findingCount: 1, partial: false },
  };
}

function buildReports(): { changeReport: ChangeReport; impactReport: ImpactReportV11 } {
  const baseSnapshot = snapshot("a".repeat(64));
  const headSnapshot = snapshot("c".repeat(64));
  const cs = changeSet();
  const symbolChanges: SymbolChange[] = [];
  const changeReport = buildChangeReport({
    analysisId: "d".repeat(64),
    baseSnapshot,
    headSnapshot,
    effectiveBaseOid: hex40,
    headOid: hex40,
    gitVersion: "git version 2.55.0",
    comparison: "direct",
    effectiveLimits: LIMITS,
    changeSet: cs,
    symbolChanges,
  });
  const impactReport = buildImpactReport({
    analysisId: "d".repeat(64),
    baseSnapshot,
    headSnapshot,
    effectiveBaseOid: hex40,
    headOid: hex40,
    gitVersion: "git version 2.55.0",
    comparison: "direct",
    effectiveLimits: LIMITS,
    changeSet: cs,
    symbolChanges,
    impact: impactFixture(),
    testIntelligence: {
      testFiles: [],
      recommendations: [
        {
          id: "r1",
          findingId: "f1",
          targetType: "file",
          targetId: "file:src/evil`|pipe.ts",
          targetPath: "src/evil`|pipe.ts",
          testFileId: "file:src/evil.test.ts",
          testPath: "src/evil.test.ts",
          tier: 2,
          basis: "path-convention",
          certainty: "inferred",
          confidence: 0.7,
          graphDistance: 1,
        },
      ],
      testGaps: [],
      evidence: [],
      gaps: [],
    },
    riskAssessments: [
      {
        id: "ra1",
        findingId: "f1",
        score: 55,
        band: "high",
        modelVersion: "risk-model/0.1",
        mode: "full",
        factors: [
          { id: "changeSeverity", rawValue: 0.9, normalized: 0.9, weight: 0.28, contribution: 0.252, evidenceIds: ["sc1"] },
          { id: "testGap", rawValue: 1, normalized: 1, weight: 0.17, contribution: 0.17, evidenceIds: [] },
        ],
      },
    ],
    coverage: {
      status: "valid",
      format: "istanbul",
      artifactDigest: "e".repeat(64),
      files: [{ path: "src/evil`|pipe.ts", format: "istanbul", stale: false, fraction: 0.5 }],
      symbols: [],
      gaps: [],
    },
  });
  return { changeReport, impactReport };
}

describe("renderMarkdownReport", () => {
  it("renders all required sections deterministically", () => {
    const { changeReport, impactReport } = buildReports();
    const md = renderMarkdownReport({ changeReport, impactReport });
    const again = renderMarkdownReport({ changeReport, impactReport });
    expect(again).toBe(md);
    for (const heading of [
      "# ChangeImpact analysis",
      "## Summary",
      "## Changes",
      "## Changed symbols",
      "## Impact findings",
      "## Risk by finding",
      "## Recommended tests",
      "## Test gaps",
      "## Coverage observations",
      "## Gaps and limitations",
      "## Evidence appendix",
    ]) {
      expect(md).toContain(heading);
    }
    expect(md).toContain("high 55");
    expect(md).toContain("changeSeverity");
    expect(md).toContain("Status: valid");
    expect(md).toContain("src/evil.test.ts");
  });

  it("escapes injected markdown in paths, specifiers, and evidence", () => {
    const { changeReport, impactReport } = buildReports();
    const md = renderMarkdownReport({ changeReport, impactReport });
    // No injected heading line, no raw HTML, no live link/code fence break.
    const lines = md.split("\n");
    expect(lines.some((l) => l.startsWith("# injected"))).toBe(false);
    expect(md).not.toContain("<script>alert(1)</script>");
    expect(md).not.toContain("evil`|pipe");
    expect(md).toContain("evil\\`\\|pipe.ts");
    expect(md).toContain("\\<script\\>");
    expect(escapeMarkdown("a\n# heading")).toBe("a \\# heading");
    expect(escapeMarkdown("x\u0001y")).toBe("x\ufffdy");
    expect(escapeMarkdown("a\u0007b")).toBe("a\ufffdb");
  });
});
