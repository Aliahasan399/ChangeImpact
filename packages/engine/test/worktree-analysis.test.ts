import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runChangeAnalysis } from "@changeimpact/engine";

/**
 * ADR-025 working-tree capture (M2-5): real temp repositories exercising
 * staged/unstaged/MM/AD/untracked/unmerged states plus deterministic
 * mutation-during-capture via the attempt hook.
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

function initRepo(): { dir: string; base: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-wt-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
  writeFileSync(path.join(dir, "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(dir, "del.txt"), "delete me\n");
  writeFileSync(path.join(dir, "mode.sh"), "echo hi\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

const wt = (dir: string, base: string, extra: object = {}) =>
  runChangeAnalysis({ root: dir, base, head: "WORKING_TREE", comparison: "direct", ...extra });

describe("WORKING_TREE analysis (ADR-025)", () => {
  it("clean worktree yields an empty working-tree snapshot", async () => {
    const { dir, base } = initRepo();
    const result = await wt(dir, base);
    expect(result.headKind).toBe("working-tree");
    expect(result.headSnapshot.kind).toBe("working-tree");
    expect(result.headSnapshot.dirty).toBe(true);
    expect(result.headOid).toBe(base);
    expect(result.changeSet.files).toEqual([]);
    expect(result.changeSet.stats.fed).toBe(0);
  });

  it("detects unstaged and staged modifications and MM mixed state as one change", { timeout: 120_000 }, async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "a.txt"), "one\nTWO\n");
    let result = await wt(dir, base);
    expect(result.changeSet.files.map((f) => f.kind)).toEqual(["modified"]);

    git(dir, "add", "a.txt");
    writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\n");
    result = await wt(dir, base);
    expect(result.changeSet.files).toHaveLength(1);
    expect(result.changeSet.files[0]?.kind).toBe("modified");
    expect(result.changeSet.files[0]?.newPath?.display).toBe("a.txt");
  });

  it("detects staged addition and staged deletion", async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "new.txt"), "new\n");
    git(dir, "add", "new.txt");
    git(dir, "rm", "-q", "del.txt");
    const result = await wt(dir, base);
    const kinds = result.changeSet.files.map((f) => f.kind).sort();
    expect(kinds).toEqual(["added", "deleted"]);
  });

  it("detects unstaged deletion", async () => {
    const { dir, base } = initRepo();
    rmSync(path.join(dir, "del.txt"));
    const result = await wt(dir, base);
    expect(result.changeSet.files.map((f) => f.kind)).toEqual(["deleted"]);
  });

  it("excludes untracked files by default with a gap, includes them on opt-in", { timeout: 120_000 }, async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "untracked.txt"), "u\n");
    const excluded = await wt(dir, base);
    expect(excluded.changeSet.files).toEqual([]);
    expect(excluded.changeSet.gaps).toEqual([
      expect.objectContaining({ code: "untracked-files-skipped", count: 1 }),
    ]);

    const included = await wt(dir, base, { gitConfig: { includeUntracked: true } });
    expect(included.changeSet.files.map((f) => f.kind)).toEqual(["added"]);
    expect(included.changeSet.files[0]?.newPath?.display).toBe("untracked.txt");
    expect(included.headSnapshot.includeUntracked).toBe(true);
  });

  it("emits staged-add-deleted-in-worktree for AD paths without a file change", async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "ad.txt"), "ad\n");
    git(dir, "add", "ad.txt");
    rmSync(path.join(dir, "ad.txt"));
    const result = await wt(dir, base);
    expect(result.changeSet.files.some((f) => f.newPath?.display === "ad.txt")).toBe(false);
    expect(result.changeSet.gaps).toEqual([
      expect.objectContaining({
        code: "staged-add-deleted-in-worktree",
        filePath: "ad.txt",
      }),
    ]);
  });

  it("detects staged mode-only changes", async () => {
    const { dir, base } = initRepo();
    // POSIX: the worktree diff reads the on-disk mode, so chmod the file.
    // Windows (core.fileMode=false): force the index mode instead.
    if (process.platform === "win32") {
      git(dir, "update-index", "--chmod=+x", "mode.sh");
    } else {
      chmodSync(path.join(dir, "mode.sh"), 0o755);
    }
    const result = await wt(dir, base);
    const modeOnly = result.changeSet.files.find((f) => f.kind === "mode-only");
    expect(modeOnly).toBeDefined();
    expect(modeOnly?.modeChanged).toBe(true);
    expect(modeOnly?.hunks).toEqual([]);
  });

  it("fails with E_GIT_UNMERGED on an unmerged index", async () => {
    const { dir } = initRepo();
    git(dir, "checkout", "-qb", "feature");
    writeFileSync(path.join(dir, "a.txt"), "feature\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "feature");
    git(dir, "checkout", "-q", "-");
    writeFileSync(path.join(dir, "a.txt"), "main\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "main");
    const merge = spawnSync("git", ["merge", "feature"], {
      cwd: dir,
      shell: false,
      encoding: "utf8",
    });
    expect(merge.status).not.toBe(0);
    const base = git(dir, "rev-parse", "HEAD");
    await expect(wt(dir, base)).rejects.toMatchObject({ code: "E_GIT_UNMERGED" });
  });

  it("recovers from a one-time mutation during capture via retry", async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "a.ts"), "export const a = 2;\n");
    let mutated = false;
    const result = await runChangeAnalysis({
      root: dir,
      base,
      head: "WORKING_TREE",
      comparison: "direct",
      onWorktreeCaptureAttempt: (attempt) => {
        if (attempt === 0 && !mutated) {
          mutated = true;
          appendFileSync(path.join(dir, "a.ts"), "export const b = 3;\n");
        }
      },
    });
    expect(result.changeSet.files.map((f) => f.kind)).toEqual(["modified"]);
    expect(result.changeSet.files[0]?.newPath?.display).toBe("a.ts");
  });

  it("fails with E_GIT_WORKTREE_CHANGED when mutation persists across retries", async () => {
    const { dir, base } = initRepo();
    await expect(
      runChangeAnalysis({
        root: dir,
        base,
        head: "WORKING_TREE",
        comparison: "direct",
        onWorktreeCaptureAttempt: () => {
          appendFileSync(path.join(dir, "a.ts"), "export const z = 9;\n");
        },
      }),
    ).rejects.toMatchObject({ code: "E_GIT_WORKTREE_CHANGED" });
  });

  it("produces deterministic snapshot and analysis identity for a clean capture", async () => {
    const { dir, base } = initRepo();
    writeFileSync(path.join(dir, "a.txt"), "changed\n");
    const first = await wt(dir, base);
    const second = await wt(dir, base);
    expect(second.headSnapshot.id).toBe(first.headSnapshot.id);
    expect(second.analysisId).toBe(first.analysisId);
    expect(second.changeSet).toEqual(first.changeSet);
  });
});
