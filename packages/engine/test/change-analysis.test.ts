import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runChangeAnalysis } from "@changeimpact/engine";

/**
 * Stage 4 end-to-end coverage: the public engine API against real temporary
 * Git repositories (no mocked Git output for the workflow cases).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.trim();
}

function initRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-engine-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  return dir;
}

function commitAll(dir: string, message: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

function seedRepo(): { dir: string; base: string } {
  const dir = initRepo();
  writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(path.join(dir, "del.txt"), "delete me\n");
  writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
  writeFileSync(path.join(dir, "mode.sh"), "echo hi\n");
  writeFileSync(
    path.join(dir, "old.txt"),
    Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n") + "\n",
  );
  const base = commitAll(dir, "v1");
  writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
  rmSync(path.join(dir, "del.txt"));
  writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 9, 2, 3, 255]));
  git(dir, "mv", "old.txt", "new.txt");
  writeFileSync(
    path.join(dir, "new.txt"),
    Array.from({ length: 10 }, (_, i) => (i === 5 ? "lineFiveChanged" : `line${i}`)).join("\n") +
      "\n",
  );
  writeFileSync(path.join(dir, "added.txt"), "brand new\n");
  // Stage everything from the filesystem first, then force the index mode:
  // a later `git add -A` would restage mode.sh from its on-disk 0644 mode
  // and erase the chmod on POSIX (Windows fileMode=false masks this).
  git(dir, "add", "-A");
  git(dir, "update-index", "--chmod=+x", "mode.sh");
  git(dir, "commit", "-qm", "v2");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, base: head === base ? base : base };
}

describe("runChangeAnalysis end-to-end", () => {
  it("analyzes a mixed change set through the public API", async () => {
    const { dir, base } = seedRepo();
    const result = await runChangeAnalysis({ root: dir, base, head: "HEAD", comparison: "direct" });

    expect(result.comparison).toBe("direct");
    expect(result.effectiveBaseOid).toBe(base);
    expect(result.headOid).toMatch(/^[0-9a-f]{40}$/);
    expect(result.analysisId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.baseSnapshot.id).toMatch(/^[0-9a-f]{64}$/);
    expect(result.headSnapshot.id).not.toBe(result.baseSnapshot.id);

    const kinds = result.changeSet.files.map((f) => f.kind).sort();
    expect(kinds).toContain("modified");
    expect(kinds).toContain("added");
    expect(kinds).toContain("deleted");
    expect(kinds).toContain("renamed");
    expect(kinds).toContain("mode-only");

    const stats = result.changeSet.stats;
    const kindSum =
      stats.added +
      stats.deleted +
      stats.modified +
      stats.renamed +
      stats.copied +
      stats.typeChanged +
      stats.modeOnly +
      stats.unsupported;
    expect(kindSum).toBe(result.changeSet.files.length);
    expect(stats.binary).toBe(1);
    expect(stats.binary).toBeLessThanOrEqual(stats.fed);
    expect(stats.hunks).toBe(result.changeSet.files.reduce((n, f) => n + f.hunks.length, 0));
    expect(stats.unmappedLineRanges).toBe(0);

    const binaryFile = result.changeSet.files.find((f) => f.binary);
    expect(binaryFile?.gaps).toEqual([
      expect.objectContaining({ code: "binary-diff", count: 1 }),
    ]);
    const modeOnly = result.changeSet.files.find((f) => f.kind === "mode-only");
    expect(modeOnly?.modeChanged).toBe(true);
    expect(modeOnly?.hunks).toEqual([]);
    for (const file of result.changeSet.files) {
      expect(typeof file.modeChanged).toBe("boolean");
    }
  });

  it("is deterministic: repeated runs produce identical results and identity", async () => {
    const { dir, base } = seedRepo();
    const first = await runChangeAnalysis({ root: dir, base, head: "HEAD", comparison: "direct" });
    const second = await runChangeAnalysis({ root: dir, base, head: "HEAD", comparison: "direct" });
    expect(second.analysisId).toBe(first.analysisId);
    expect(second.changeSet).toEqual(first.changeSet);
  });

  it("returns an empty change set for identical base and head", async () => {
    const { dir, base } = seedRepo();
    const result = await runChangeAnalysis({ root: dir, base, head: base, comparison: "direct" });
    expect(result.changeSet.files).toEqual([]);
    expect(result.changeSet.stats.fed).toBe(0);
    expect(result.changeSet.gaps).toEqual([]);
  });

  it("uses merge-base by default and reports it", async () => {
    const dir = initRepo();
    writeFileSync(path.join(dir, "shared.txt"), "shared\n");
    const ancestor = commitAll(dir, "ancestor");
    // main advances
    writeFileSync(path.join(dir, "main-only.txt"), "main\n");
    const mainTip = commitAll(dir, "main");
    // feature branch from ancestor
    git(dir, "checkout", "-qb", "feature", ancestor);
    writeFileSync(path.join(dir, "feature-only.txt"), "feature\n");
    const featureTip = commitAll(dir, "feature");

    const result = await runChangeAnalysis({
      root: dir,
      base: mainTip,
      head: featureTip,
    });
    expect(result.comparison).toBe("merge-base");
    expect(result.effectiveBaseOid).toBe(ancestor);
    expect(result.changeSet.mergeBase).toBe(ancestor);
    expect(result.changeSet.files.map((f) => f.newPath?.display)).toEqual(["feature-only.txt"]);
  });

  it("excludes maxTotalBlobBytes from analysis identity but includes content-affecting limits", async () => {
    const { dir, base } = seedRepo();
    const small = await runChangeAnalysis({
      root: dir,
      base,
      head: "HEAD",
      comparison: "direct",
      gitConfig: { maxTotalBlobBytes: 1024 * 1024 },
    });
    const large = await runChangeAnalysis({
      root: dir,
      base,
      head: "HEAD",
      comparison: "direct",
      gitConfig: { maxTotalBlobBytes: 4 * 1024 * 1024 * 1024 },
    });
    expect(large.analysisId).toBe(small.analysisId);

    const thresholdChanged = await runChangeAnalysis({
      root: dir,
      base,
      head: "HEAD",
      comparison: "direct",
      gitConfig: { renameThreshold: 99 },
    });
    expect(thresholdChanged.analysisId).not.toBe(small.analysisId);
  });

  it("synthesizes file-too-large gaps under a tiny maxBlobBytes", async () => {
    const { dir, base } = seedRepo();
    const result = await runChangeAnalysis({
      root: dir,
      base,
      head: "HEAD",
      comparison: "direct",
      gitConfig: { maxBlobBytes: 4 },
    });
    expect(result.changeSet.stats.fed).toBeLessThan(
      result.changeSet.files.length,
    );
    expect(
      result.changeSet.gaps.some(
        (g) => g.code === "file-too-large" && g.detail === "blob-size-exceeds-maxBlobBytes",
      ),
    ).toBe(true);
  });

  it("fails atomically when the aggregate blob budget is exceeded", async () => {
    const { dir, base } = seedRepo();
    await expect(
      runChangeAnalysis({
        root: dir,
        base,
        head: "HEAD",
        comparison: "direct",
        gitConfig: { maxTotalBlobBytes: 10 },
      }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("rejects invalid configuration and unknown refs without partial results", async () => {
    const { dir, base } = seedRepo();
    await expect(
      runChangeAnalysis({
        root: dir,
        base,
        head: "HEAD",
        gitConfig: { maxTotalBlobBytes: 0 },
      }),
    ).rejects.toThrow();
    await expect(
      runChangeAnalysis({ root: dir, base: "refs/heads/does-not-exist", head: "HEAD" }),
    ).rejects.toMatchObject({ code: "E_GIT" });
  });
});
