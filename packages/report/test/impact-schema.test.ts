import { describe, expect, it } from "vitest";
import { ImpactReportSchema, parseImpactReport } from "@changeimpact/report";

/**
 * M3-3 `impact-report@1.0` schema boundary (ADR-008/009): strict objects,
 * no risk/test/AI fields, confidence bounds enforced.
 */

const hex40 = "1".repeat(40);
const hex64 = "a".repeat(64);

function validReport() {
  return {
    schemaVersion: "1.0",
    tool: { name: "changeimpact", version: "0.1.0", phase: "impact-analysis" },
    scan: {
      analysisId: hex64,
      baseSnapshotId: hex64,
      headSnapshotId: hex64,
      repositoryId: hex64,
      baseOid: hex40,
      headOid: hex40,
      gitVersion: "git version 2.55.0",
      comparison: "direct",
      fileChangeCount: 1,
      symbolChangeCount: 1,
      findingCount: 1,
      evidenceCount: 1,
      gapCount: 0,
      seedCount: 1,
      visitedNodes: 2,
      partial: false,
      effectiveLimits: {
        maxFileBytes: 2097152,
        maxBlobBytes: 2097152,
        maxGaps: 500,
        maxSymbolMatchesPerHunk: 16,
        maxRenameCandidates: 8,
      },
    },
    findings: [
      {
        id: "finding-1",
        targetType: "file",
        targetId: "file:src/a.ts",
        targetPath: "src/a.ts",
        classification: "direct",
        depth: 1,
        certainty: "confirmed",
        confidence: 0.95,
        seedId: "file:src/seed.ts",
        evidencePath: ["edge-1"],
        evidenceRefs: ["evidence-1"],
      },
    ],
    evidence: [
      {
        id: "evidence-1",
        kind: "import-specifier",
        filePath: "src/a.ts",
        edgeId: "edge-1",
        certainty: "confirmed",
        confidence: 0.95,
        spanStart: 10,
        spanEnd: 22,
        specifier: "./seed.js",
      },
    ],
    gaps: [],
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("impact-report@1.0", () => {
  it("accepts a valid impact report", () => {
    expect(ImpactReportSchema.safeParse(validReport()).success).toBe(true);
    expect(parseImpactReport(validReport()).schemaVersion).toBe("1.0");
  });

  it("rejects later-phase fields at every level", () => {
    for (const field of ["risk", "riskAssessment", "testRecommendation", "ai", "finding"]) {
      const report = clone(validReport()) as Record<string, unknown>;
      report[field] = {};
      expect(ImpactReportSchema.safeParse(report).success).toBe(false);
    }
    const nested = clone(validReport());
    (nested.findings[0] as Record<string, unknown>).risk = { score: 10 };
    expect(ImpactReportSchema.safeParse(nested).success).toBe(false);
    const nestedScan = clone(validReport());
    (nestedScan.scan as Record<string, unknown>).failOn = "high";
    expect(ImpactReportSchema.safeParse(nestedScan).success).toBe(false);
  });

  it("validates classifications, certainty, and confidence bounds", () => {
    const badClass = clone(validReport());
    badClass.findings[0]!.classification = "critical" as never;
    expect(ImpactReportSchema.safeParse(badClass).success).toBe(false);

    const badConfidence = clone(validReport());
    badConfidence.findings[0]!.confidence = 1.5;
    expect(ImpactReportSchema.safeParse(badConfidence).success).toBe(false);

    const badDepth = clone(validReport());
    badDepth.findings[0]!.depth = 0;
    expect(ImpactReportSchema.safeParse(badDepth).success).toBe(false);

    const emptyPath = clone(validReport());
    emptyPath.findings[0]!.evidencePath = [];
    expect(ImpactReportSchema.safeParse(emptyPath).success).toBe(false);
  });
});
