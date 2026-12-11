import { describe, expect, it } from "vitest";
import { ChangeReportSchema, parseChangeReport } from "@changeimpact/report";

const hex40 = "1".repeat(40);
const hex64 = "a".repeat(64);
const rawPath = {
  display: "src/a.ts",
  rawBase64: Buffer.from("src/a.ts", "utf8").toString("base64"),
  rawDigest: hex64,
};

function validReport() {
  return {
    schemaVersion: "1.0",
    tool: { name: "changeimpact", version: "0.1.0", phase: "git-intelligence" },
    scan: {
      analysisId: hex64,
      baseSnapshotId: hex64,
      headSnapshotId: hex64,
      repositoryId: hex64,
      baseOid: hex40,
      headOid: hex40,
      gitVersion: "git version 2.53.0",
      comparison: "merge-base",
      fileChangeCount: 1,
      symbolChangeCount: 1,
      hunkCount: 1,
      gapCount: 0,
      effectiveLimits: {
        maxFileBytes: 2 * 1024 * 1024,
        maxBlobBytes: 2 * 1024 * 1024,
        maxGaps: 500,
        maxSymbolMatchesPerHunk: 16,
        maxRenameCandidates: 8,
      },
    },
    files: [
      {
        id: "file-change-1",
        kind: "modified",
        oldPath: rawPath,
        newPath: rawPath,
        oldOid: hex40,
        newOid: hex40,
        oldMode: "file",
        newMode: "file",
        modeChanged: false,
        binary: false,
        hunks: [
          { id: "hunk-1", oldStart: 1, oldLines: 2, newStart: 1, newLines: 3 },
        ],
        gaps: [],
      },
    ],
    symbolChanges: [
      {
        id: "symbol-change-1",
        changeId: "file-change-1",
        hunkId: "hunk-1",
        targetPath: rawPath,
        kind: "body-changed",
        certainty: "confirmed",
        confidenceBasis: "matched-signature-and-body",
      },
    ],
    gaps: [],
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("change-report@1.0", () => {
  it("accepts a valid change report", () => {
    expect(ChangeReportSchema.safeParse(validReport()).success).toBe(true);
    expect(parseChangeReport(validReport()).schemaVersion).toBe("1.0");
  });

  it("rejects future-stage fields at the top level", () => {
    for (const field of ["impact", "risk", "testRecommendation", "ai", "finding"]) {
      const report = clone(validReport()) as Record<string, unknown>;
      report[field] = {};
      expect(ChangeReportSchema.safeParse(report).success).toBe(false);
    }
  });

  it("rejects future-stage fields in nested objects", () => {
    const withFileField = clone(validReport());
    (withFileField.files[0] as Record<string, unknown>).impact = "direct";
    expect(ChangeReportSchema.safeParse(withFileField).success).toBe(false);

    const withSymbolField = clone(validReport());
    (withSymbolField.symbolChanges[0] as Record<string, unknown>).risk = 10;
    expect(ChangeReportSchema.safeParse(withSymbolField).success).toBe(false);

    const withScanField = clone(validReport());
    (withScanField.scan as Record<string, unknown>).testRecommendation = [];
    expect(ChangeReportSchema.safeParse(withScanField).success).toBe(false);
  });

  it("rejects serialized numeric confidence weights", () => {
    const report = clone(validReport());
    (report.symbolChanges[0] as Record<string, unknown>).confidence = 0.95;
    expect(ChangeReportSchema.safeParse(report).success).toBe(false);
  });

  it("requires modeChanged on every file change (ADR-030 §25)", () => {
    const report = clone(validReport());
    delete (report.files[0] as Record<string, unknown>).modeChanged;
    expect(ChangeReportSchema.safeParse(report).success).toBe(false);
  });

  it("validates RawPath fields", () => {
    const report = clone(validReport());
    report.files[0]!.newPath!.rawDigest = "not-a-digest";
    expect(ChangeReportSchema.safeParse(report).success).toBe(false);
  });
});
