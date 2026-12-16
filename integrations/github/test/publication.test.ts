import { describe, expect, it } from "vitest";
import type { ChangeReport, ImpactReportV11 } from "@changeimpact/report";
import {
  annotationBatches,
  buildAnnotations,
  escapeCommentText,
  prCommentMarker,
  renderPrComment,
} from "../src/comment.js";

function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "f1",
    targetType: "file",
    targetId: "file:src/a.ts",
    targetPath: "src/a.ts",
    classification: "direct",
    depth: 1,
    certainty: "confirmed",
    confidence: 0.9,
    seedId: "seed-1",
    evidenceRefs: ["ev1"],
    evidencePath: ["edge-1"],
    ...overrides,
  };
}

function impactReport(
  overrides: Record<string, unknown> = {},
): ImpactReportV11 {
  const report = {
    schemaVersion: "1.1",
    tool: { name: "changeimpact", version: "0.1.0", phase: "impact-analysis" },
    scan: {
      analysisId: "a".repeat(64),
      baseSnapshotId: "s1",
      headSnapshotId: "s2",
      repositoryId: "b".repeat(64),
      baseOid: "a".repeat(40),
      headOid: "b".repeat(40),
      comparison: "merge-base",
      partial: false,
      fileChangeCount: 1,
      symbolChangeCount: 1,
      findingCount: 1,
      evidenceCount: 1,
      seedCount: 1,
      visitedNodes: 3,
      gapCount: 0,
      recommendationCount: 0,
      testGapCount: 0,
      riskAssessmentCount: 1,
      riskModelVersion: "risk-model/0.1",
      riskModelMode: "full",
      coverageStatus: "not-provided",
    },
    findings: [finding()],
    evidence: [
      {
        id: "ev1",
        kind: "import-specifier",
        edgeId: "edge-1",
        filePath: "src/a.ts",
        certainty: "confirmed",
        confidence: 0.95,
        spanStart: 3,
        spanEnd: 5,
      },
    ],
    gaps: [],
    testInventory: [],
    recommendations: [],
    testGaps: [],
    coverage: { status: "not-provided", files: [], symbols: [] },
    riskAssessments: [
      {
        id: "ra1",
        findingId: "f1",
        score: 80,
        band: "high",
        modelVersion: "risk-model/0.1",
        mode: "full",
        factors: [],
      },
    ],
    ...overrides,
  };
  return report as unknown as ImpactReportV11;
}

function changeReport(): ChangeReport {
  return {
    schemaVersion: "1.0",
    tool: { name: "changeimpact", version: "0.1.0", phase: "git-intelligence" },
    scan: {
      analysisId: "a".repeat(64),
      baseSnapshotId: "s1",
      headSnapshotId: "s2",
      repositoryId: "b".repeat(64),
      baseOid: "a".repeat(40),
      headOid: "b".repeat(40),
      comparison: "merge-base",
      partial: false,
      fileChangeCount: 1,
      symbolChangeCount: 1,
      findingCount: 0,
      evidenceCount: 0,
      seedCount: 0,
      visitedNodes: 0,
      gapCount: 0,
    },
    files: [
      {
        id: "fc1",
        kind: "modified",
        newPath: {
          display: "src/a.ts",
          rawBase64: Buffer.from("src/a.ts", "utf8").toString("base64"),
          rawDigest: "d".repeat(64),
        },
        oldPath: {
          display: "src/a.ts",
          rawBase64: Buffer.from("src/a.ts", "utf8").toString("base64"),
          rawDigest: "d".repeat(64),
        },
        modeChanged: false,
        binary: false,
        hunks: [{ id: "h1", oldStart: 1, oldLines: 3, newStart: 1, newLines: 6 }],
        gaps: [],
      },
    ],
    symbolChanges: [],
    gaps: [],
  } as unknown as ChangeReport;
}

describe("escapeCommentText", () => {
  it("neutralizes fences, HTML, pipes, and newlines", () => {
    const out = escapeCommentText("a`<script>|x|\n## fake heading");
    expect(out).not.toContain("`");
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("\n");
    expect(out.startsWith("##")).toBe(false);
  });
});

describe("renderPrComment", () => {
  it("renders marker, bounded findings, gate, and optional dashboard link", () => {
    const body = renderPrComment({
      impact: impactReport(),
      change: changeReport(),
      conclusion: "failure",
      reason: "fail-on-threshold",
      failOn: "high",
      githubRepositoryId: 111,
      pullNumber: 12,
      maxFindings: 10,
    });
    expect(body.startsWith(prCommentMarker(111, 12))).toBe(true);
    expect(body).toContain("src/a.ts");
    expect(body).toContain("risk high (80)");
    expect(body).toContain("Gate:");
    expect(body).not.toContain("dashboard");
  });

  it("escapes malicious paths and stays within the size bound", () => {
    const evil = finding({
      id: "f-evil",
      targetPath: "src/`bad<t>.ts`|\n## pwned",
      evidenceRefs: ["ev1"],
    });
    const many = Array.from({ length: 60 }, (_, i) =>
      finding({ id: `f${i}`, targetPath: `src/f${i}.ts`, evidenceRefs: ["ev1"] }),
    );
    const body = renderPrComment({
      impact: impactReport({
        findings: [evil, ...many],
        scan: {
          ...(impactReport().scan as Record<string, unknown>),
          findingCount: 61,
        },
      }),
      change: changeReport(),
      conclusion: "neutral",
      reason: null,
      failOn: "high",
      githubRepositoryId: 111,
      pullNumber: 12,
      maxFindings: 50,
      publicBaseUrl: "https://dashboard.example.com",
      runId: "123e4567-e89b-42d3-a456-426614174000",
    });
    expect(body.length).toBeLessThanOrEqual(65_000);
    expect(body.startsWith(prCommentMarker(111, 12))).toBe(true);
    expect(body.split("\n").some((line) => line.startsWith("## pwned"))).toBe(false);
    expect(body).toContain("https://dashboard.example.com/runs/");
  });
});

describe("buildAnnotations", () => {
  it("annotates only spans proven inside changed-file hunks", () => {
    const mapping = buildAnnotations(impactReport(), changeReport());
    expect(mapping.annotations).toHaveLength(1);
    expect(mapping.annotations[0]).toMatchObject({
      path: "src/a.ts",
      start_line: 3,
      end_line: 5,
      annotation_level: "failure",
    });
    expect(mapping.unannotatedCount).toBe(0);
  });

  it("excludes spans outside hunks and findings without spans", () => {
    const report = impactReport({
      findings: [
        finding({ id: "f-out" }),
        finding({ id: "f-nospan", evidenceRefs: ["ev-nospan"] }),
      ],
      evidence: [
        {
          id: "ev1",
          kind: "import-specifier",
          edgeId: "e1",
          filePath: "src/a.ts",
          certainty: "confirmed",
          confidence: 0.9,
          spanStart: 99,
          spanEnd: 100,
        },
        {
          id: "ev-nospan",
          kind: "import-specifier",
          edgeId: "e2",
          filePath: "src/a.ts",
          certainty: "confirmed",
          confidence: 0.9,
        },
      ],
      riskAssessments: [],
    });
    const mapping = buildAnnotations(report, changeReport());
    expect(mapping.annotations).toHaveLength(0);
    expect(mapping.unannotatedCount).toBe(2);
  });

  it("batches at most 50 annotations per request", () => {
    const annotations = Array.from({ length: 120 }, (_, i) => ({
      path: "src/a.ts",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "notice" as const,
      title: "t",
      message: "m",
    }));
    const batches = annotationBatches(annotations);
    expect(batches.map((b) => b.length)).toEqual([50, 50, 20]);
  });
});
