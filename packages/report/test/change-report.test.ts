import { describe, expect, it } from "vitest";
import {
  buildChangeReport,
  parseChangeReport,
  stringifyChangeReport,
  type ChangeReportBuildInput,
} from "@changeimpact/report";
import type {
  FileChange,
  GitChangeSet,
  RawPath,
  Snapshot,
} from "@changeimpact/core";

/**
 * M2-7 change-report builder: deterministic projection of engine outputs
 * into strict `change-report@1.0` (sorted arrays, sanitized gaps, counts).
 */

const hex40 = "1".repeat(40);
const hex64a = "a".repeat(64);
const hex64b = "b".repeat(64);

function rawPath(display: string): RawPath {
  return {
    display,
    rawBase64: Buffer.from(display, "utf8").toString("base64"),
    rawDigest: hex64a,
  };
}

function snapshot(id: string): Snapshot {
  return {
    id,
    repositoryId: hex64b,
    kind: "commit",
    commitSha: hex40,
    dirty: false,
    includeUntracked: false,
    treeDigest: hex64a,
    tree: [],
    gaps: [],
  };
}

function fileChange(overrides: Partial<FileChange> = {}): FileChange {
  return {
    id: "fc-2",
    kind: "modified",
    oldPath: rawPath("src/b.ts"),
    newPath: rawPath("src/b.ts"),
    oldOid: hex40,
    newOid: hex40,
    oldMode: "file",
    newMode: "file",
    modeChanged: false,
    binary: false,
    hunks: [
      { id: "h2", oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 },
      { id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
    ],
    gaps: [],
    ...overrides,
  };
}

function input(overrides: Partial<ChangeReportBuildInput> = {}): ChangeReportBuildInput {
  const baseSnapshot = snapshot(hex64a);
  const headSnapshot = snapshot("c".repeat(64));
  const changeSet: GitChangeSet = {
    id: "cs-1",
    baseSnapshotId: baseSnapshot.id,
    headSnapshotId: headSnapshot.id,
    comparison: "direct",
    files: [
      fileChange(),
      fileChange({
        id: "fc-1",
        kind: "added",
        oldPath: undefined,
        newPath: rawPath("src/a.ts"),
        oldOid: undefined,
        hunks: [{ id: "h0", oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }],
      }),
    ],
    stats: {
      added: 1, deleted: 0, modified: 1, renamed: 0, copied: 0,
      typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 2, binary: 0,
      hunks: 3, unmappedLineRanges: 0,
    },
    gaps: [
      { code: "binary-diff", detail: "binary-marker", count: 1, filePath: "src/b.ts" },
    ],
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
    symbolChanges: [
      {
        id: "sc-2",
        changeId: "fc-2",
        hunkId: "h1",
        targetPath: rawPath("src/b.ts"),
        symbolId: "sym-b",
        oldSymbolId: "sym-b-old",
        newSymbolId: "sym-b",
        kind: "body-changed",
        certainty: "confirmed",
        confidenceBasis: "body-hash",
        lineRange: { start: 1, end: 3 },
      },
      {
        id: "sc-1",
        changeId: "fc-1",
        targetPath: rawPath("src/a.ts"),
        symbolId: "sym-a",
        newSymbolId: "sym-a",
        kind: "symbol-added",
        certainty: "confirmed",
        confidenceBasis: "added-lines",
      },
    ],
    symbolMappingGaps: [
      { code: "binary-diff", detail: "binary-marker", count: 1, filePath: "src/b.ts" },
      { code: "unmapped-line-range", detail: "hunk-without-symbol-match", count: 1, filePath: "src/a.ts" },
    ],
    ...overrides,
  };
}

describe("buildChangeReport", () => {
  it("produces a schema-valid, deterministically ordered report", () => {
    const report = buildChangeReport(input());
    expect(parseChangeReport(report)).toEqual(report);
    expect(report.tool).toEqual({
      name: "changeimpact",
      version: "0.1.0",
      phase: "git-intelligence",
    });
    expect(report.scan).toMatchObject({
      fileChangeCount: 2,
      symbolChangeCount: 2,
      hunkCount: 3,
      gapCount: 2,
      comparison: "direct",
    });
    // Files sorted by primary display; hunks by oldStart.
    expect(report.files.map((f) => f.id)).toEqual(["fc-1", "fc-2"]);
    expect(report.files[1]?.hunks.map((h) => h.id)).toEqual(["h1", "h2"]);
    // Symbol changes sorted by target display.
    expect(report.symbolChanges.map((s) => s.id)).toEqual(["sc-1", "sc-2"]);
    // Gaps: duplicate binary-diff collapsed, survivors sorted by code.
    expect(report.gaps.map((g) => g.code)).toEqual([
      "binary-diff",
      "unmapped-line-range",
    ]);
    // No numeric confidence anywhere in the serialized form.
    expect(stringifyChangeReport(report)).not.toContain("confidence\":");
    expect(stringifyChangeReport(report)).toContain("body-changed");
  });

  it("is byte-deterministic under input permutation", () => {
    const base = input();
    const permuted = input({
      symbolChanges: [...base.symbolChanges].reverse(),
      changeSet: {
        ...base.changeSet,
        files: [...base.changeSet.files].reverse(),
      },
    });
    expect(stringifyChangeReport(buildChangeReport(permuted))).toBe(
      stringifyChangeReport(buildChangeReport(input())),
    );
  });

  it("sanitizes absolute paths out of gap details", () => {
    const report = buildChangeReport(
      input({
        symbolMappingGaps: [
          {
            code: "scan-error",
            detail: "failed at C:\\Users\\someone\\secret for /Users/someone/x",
            count: 1,
          },
        ],
      }),
    );
    const serialized = stringifyChangeReport(report);
    expect(serialized).not.toContain("someone");
    expect(serialized).toContain("<absolute-path>");
  });

  it("rejects mismatched repository or snapshot identities", () => {
    const badRepo = input();
    expect(() =>
      buildChangeReport({
        ...badRepo,
        headSnapshot: { ...badRepo.headSnapshot, repositoryId: "e".repeat(64) },
      }),
    ).toThrow(expect.objectContaining({ code: "E_REPO_INVALID" }));

    expect(() =>
      buildChangeReport({
        ...badRepo,
        baseSnapshot: snapshot("f".repeat(64)),
      }),
    ).toThrow(expect.objectContaining({ code: "E_REPO_INVALID" }));
  });
});
