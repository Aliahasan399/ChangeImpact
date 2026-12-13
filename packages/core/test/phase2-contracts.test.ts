import { describe, expect, it } from "vitest";
import {
  ERROR_CODES,
  GAP_CODES,
  GitConfigSchema,
  analysisId,
  canonicalHash,
  changeSetId,
  effectiveLimitsHash,
  fileChangeId,
  gitConfigHash,
  hunkId,
  rawPathDigest,
  resolveGitConfig,
  snapshotId,
  symbolChangeId,
  treeDigest,
  type TreeDigestEntry,
} from "@changeimpact/core";

const hex64 = "a".repeat(64);

function entry(path: string, objectRef: string): TreeDigestEntry {
  return {
    rawPathBase64: Buffer.from(path, "utf8").toString("base64"),
    rawDigest: hex64,
    mode: "file",
    objectRef,
    size: 10,
  };
}

describe("Phase 2 Git configuration", () => {
  it("provides approved defaults", () => {
    const config = resolveGitConfig();
    expect(config.comparison).toBe("merge-base");
    expect(config.includeUntracked).toBe(false);
    expect(config.commandTimeoutMs).toBe(30_000);
    expect(config.maxOutputBytes).toBe(64 * 1024 * 1024);
    expect(config.maxPatchBytes).toBe(32 * 1024 * 1024);
    expect(config.maxChangedFiles).toBe(5_000);
    expect(config.maxHunks).toBe(50_000);
    expect(config.maxHunkLines).toBe(100_000);
    expect(config.maxBlobBytes).toBe(2 * 1024 * 1024);
    expect(config.maxTotalBlobBytes).toBe(512 * 1024 * 1024);
    expect(config.maxSymbolMatchesPerHunk).toBe(16);
    expect(config.maxRenameCandidates).toBe(8);
    expect(config.renameThreshold).toBe(50);
    expect(config.copyThreshold).toBe(80);
    expect(config.detectCopies).toBe(false);
    expect(config.worktreeConsistencyRetries).toBe(1);
    expect(config.rawPathBytes).toBe(4_096);
  });

  it("enforces maxima and rejects unknown fields", () => {
    expect(() => GitConfigSchema.parse({ commandTimeoutMs: 300_001 })).toThrow();
    expect(() => GitConfigSchema.parse({ renameThreshold: 101 })).toThrow();
    expect(() => GitConfigSchema.parse({ rawPathBytes: 8_193 })).toThrow();
    expect(() => GitConfigSchema.parse({ maxTotalBlobBytes: 4 * 1024 * 1024 * 1024 + 1 })).toThrow();
    expect(() => GitConfigSchema.parse({ maxTotalBlobBytes: 0 })).toThrow();
    expect(() => GitConfigSchema.parse({ maxTotalBlobBytes: 1.5 })).toThrow();
    expect(() => GitConfigSchema.parse({ unexpected: true })).toThrow();
  });

  it("accepts explicit overrides", () => {
    const config = resolveGitConfig({
      comparison: "direct",
      includeUntracked: true,
      detectCopies: true,
      renameThreshold: 25,
    });
    expect(config.comparison).toBe("direct");
    expect(config.includeUntracked).toBe(true);
    expect(config.detectCopies).toBe(true);
    expect(config.renameThreshold).toBe(25);
  });

  it("accepts maxTotalBlobBytes boundary values and normalizes overrides", () => {
    expect(resolveGitConfig({ maxTotalBlobBytes: 1 }).maxTotalBlobBytes).toBe(1);
    expect(resolveGitConfig({ maxTotalBlobBytes: 4 * 1024 * 1024 * 1024 }).maxTotalBlobBytes).toBe(
      4 * 1024 * 1024 * 1024,
    );
    expect(resolveGitConfig({ maxTotalBlobBytes: 123 }).maxTotalBlobBytes).toBe(123);
    // Existing configurations without the field keep working via the default.
    expect(resolveGitConfig({}).maxTotalBlobBytes).toBe(512 * 1024 * 1024);
  });

  it("excludes maxTotalBlobBytes from effective-limits and analysis identity (ADR-025/030)", () => {
    const effectiveOf = (config: ReturnType<typeof resolveGitConfig>) =>
      effectiveLimitsHash({
        maxFileBytes: 2 * 1024 * 1024,
        maxBlobBytes: config.maxBlobBytes,
        maxGaps: 500,
        maxSymbolMatchesPerHunk: config.maxSymbolMatchesPerHunk,
        maxRenameCandidates: config.maxRenameCandidates,
      });
    const small = resolveGitConfig({ maxTotalBlobBytes: 1024 });
    const large = resolveGitConfig({ maxTotalBlobBytes: 4 * 1024 * 1024 * 1024 });
    expect(effectiveOf(small)).toBe(effectiveOf(large));
    const base = {
      baseSnapshotId: "b".repeat(64),
      headSnapshotId: "h".repeat(64),
      gitConfigHash: gitConfigHash({ comparison: "merge-base" }),
      analyzerVersion: "0.1.0",
      gitIntelVersion: "0.1.0",
      gitVersion: "git version 2.55.0",
      reportSchemaVersion: "1.0",
    };
    expect(analysisId({ ...base, effectiveLimitsHash: effectiveOf(small) })).toBe(
      analysisId({ ...base, effectiveLimitsHash: effectiveOf(large) }),
    );
    // Sanity: a content-affecting limit change DOES move identity.
    expect(
      effectiveLimitsHash({ maxBlobBytes: small.maxBlobBytes }),
    ).not.toBe(effectiveLimitsHash({ maxBlobBytes: large.maxBlobBytes + 1 }));
  });
});

describe("Phase 2 approved codes", () => {
  it("includes Git error codes and gap codes", () => {
    expect(ERROR_CODES).toEqual(
      expect.arrayContaining([
        "E_GIT",
        "E_GIT_TIMEOUT",
        "E_GIT_UNMERGED",
        "E_GIT_UNSUPPORTED",
        "E_GIT_NOT_FOUND",
        "E_GIT_WORKTREE_CHANGED",
        "E_BASE_NOT_FOUND",
        "E_HEAD_NOT_FOUND",
        "E_GIT_MERGE_BASE_NOT_FOUND",
        "E_GIT_MERGE_BASE_AMBIGUOUS",
      ]),
    );
    expect(GAP_CODES).toEqual(
      expect.arrayContaining([
        "binary-diff",
        "symlink-change",
        "submodule-unsupported",
        "type-changed",
        "mode-only-change",
        "git-unknown-status",
        "untracked-files-skipped",
        "rename-ambiguous",
        "ambiguous-symbol-match",
        "unstable-symbol-match",
        "staged-add-deleted-in-worktree",
        "path-collision",
        "history-unavailable",
        "history-shallow",
      ]),
    );
  });
});

describe("Phase 2 deterministic identifiers", () => {
  it("uses length-prefixed hashing without concatenation collisions", () => {
    expect(canonicalHash("d", ["a", "bc"])).not.toBe(
      canonicalHash("d", ["ab", "c"]),
    );
    expect(canonicalHash("d", ["a", "bc"])).toBe(
      canonicalHash("d", ["a", "bc"]),
    );
  });

  it("computes order-independent treeDigest", () => {
    const a = entry("src/a.ts", "b".repeat(40));
    const b = entry("src/b.ts", "c".repeat(40));
    expect(treeDigest([a, b])).toBe(treeDigest([b, a]));
    expect(treeDigest([a, b])).not.toBe(
      treeDigest([a, { ...b, objectRef: "d".repeat(40) }]),
    );
  });

  it("derives rawPathDigest from raw bytes", () => {
    const bytes = Buffer.from("src/a.ts", "utf8");
    expect(rawPathDigest(bytes)).toBe(
      rawPathDigest(bytes.toString("base64")),
    );
  });

  it("separates snapshot identity from analysis identity", () => {
    const base = {
      kind: "commit" as const,
      commitSha: "1".repeat(40),
      dirty: false,
      includeUntracked: false,
      treeDigest,
    };
    const head = snapshotId({ ...base, treeDigest: treeDigest([entry("src/a.ts", "b".repeat(40))]) });
    expect(head).not.toBe(snapshotId({ ...base, dirty: true, treeDigest: head }));

    // Snapshot identity is content-only: the same content yields the same ID
    // regardless of which checkout produced it (repositoryId is not an input).
    expect(snapshotId({ ...base })).toBe(snapshotId({ ...base }));
    expect(head).not.toBe(snapshotId(base));

    const analysisInput = {
      baseSnapshotId: base.commitSha ? "b".repeat(64) : "b".repeat(64),
      headSnapshotId: head,
      gitConfigHash: gitConfigHash({ comparison: "merge-base", renameThreshold: 50, copyThreshold: 80, detectCopies: false, exclude: [] }),
      effectiveLimitsHash: effectiveLimitsHash({
        maxFileBytes: 2 * 1024 * 1024,
        maxBlobBytes: 2 * 1024 * 1024,
        maxGaps: 500,
        maxSymbolMatchesPerHunk: 16,
        maxRenameCandidates: 8,
      }),
      analyzerVersion: "0.1.0",
      gitIntelVersion: "0.1.0",
      gitVersion: "git version 2.53.0",
      reportSchemaVersion: "1.0",
      phase4Digest: "0".repeat(64),
    };
    expect(analysisId(analysisInput)).toBe(analysisId(analysisInput));
    expect(analysisId(analysisInput)).not.toBe(
      analysisId({ ...analysisInput, gitVersion: "git version 2.54.0" }),
    );
  });

  it("hashes config objects with stable key order", () => {
    expect(gitConfigHash({ b: 2, a: 1 })).toBe(gitConfigHash({ a: 1, b: 2 }));
  });

  it("builds stable change ids", () => {
    const changeId = changeSetId("b".repeat(64), "h".repeat(64), "merge-base");
    const fileChange = fileChangeId(changeId, hex64, "modified");
    const hunk = hunkId(fileChange, 1, 2, 1, 3);
    expect(hunkId(fileChange, 1, 2, 1, 3)).toBe(hunk);
    expect(symbolChangeId(fileChange, hunk, "symbol:src/a.ts#f@1:function", "body-changed")).toBe(
      symbolChangeId(fileChange, hunk, "symbol:src/a.ts#f@1:function", "body-changed"),
    );
  });
});
