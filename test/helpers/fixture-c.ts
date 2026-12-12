import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixturePath } from "./repo.js";

/**
 * Fixture Repo C (Phase 2): a two-commit history built from the static
 * `fixtures/fixture-c/{base,head}` trees — add/delete/modify/rename/copy,
 * signature/body/export/comment-only symbol changes, mode-only, binary,
 * and an unusual (space-containing) filename. The mode-only change is
 * applied via the index (`update-index --chmod=+x`) after staging, which
 * is correct on both POSIX and Windows (core.fileMode=false) hosts.
 */

export interface FixtureCRepo {
  readonly dir: string;
  readonly base: string;
  readonly head: string;
}

const FIXED_GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture C",
  GIT_AUTHOR_EMAIL: "fixture-c@example.com",
  GIT_COMMITTER_NAME: "Fixture C",
  GIT_COMMITTER_EMAIL: "fixture-c@example.com",
  GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
};

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
    env: { ...process.env, ...FIXED_GIT_ENV },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.trim();
}

function listFiles(root: string, current = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(root, full));
    else if (entry.isFile()) out.push(path.relative(root, full));
  }
  return out.sort();
}

function materialize(treeRoot: string, targetRoot: string): void {
  for (const relative of listFiles(treeRoot)) {
    const dest = path.join(targetRoot, relative);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(path.join(treeRoot, relative)));
  }
}

export function createFixtureCRepo(): FixtureCRepo {
  const fixtureRoot = fixturePath("fixture-c");
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-fixture-c-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");

  materialize(path.join(fixtureRoot, "base"), dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");

  for (const entry of readdirSync(dir)) {
    if (entry !== ".git") {
      rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
  materialize(path.join(fixtureRoot, "head"), dir);
  git(dir, "add", "-A");
  git(dir, "update-index", "--chmod=+x", "src/run.ts");
  git(dir, "commit", "-qm", "head");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

export function removeFixtureCRepo(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup mirrors the other suites.
  }
}
