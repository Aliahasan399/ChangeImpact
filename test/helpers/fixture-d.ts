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
 * Fixture Repo D (Phase 3): a realistic app history built from the static
 * `fixtures/fixture-d/{base,head}` trees — barrels (re-exports), tsconfig
 * path aliases, an import cycle, a literal dynamic import, a public
 * package entry, and a test file. Only `util.ts` and `lazy.ts` bodies
 * change between base and head. Author/committer dates are pinned so
 * commit/snapshot IDs are reproducible for the golden impact report.
 */

export interface FixtureDRepo {
  readonly dir: string;
  readonly base: string;
  readonly head: string;
}

const FIXED_GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture D",
  GIT_AUTHOR_EMAIL: "fixture-d@example.com",
  GIT_COMMITTER_NAME: "Fixture D",
  GIT_COMMITTER_EMAIL: "fixture-d@example.com",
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

export function createFixtureDRepo(): FixtureDRepo {
  const fixtureRoot = fixturePath("fixture-d");
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-fixture-d-"));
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
  git(dir, "commit", "-qm", "head");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

export function removeFixtureDRepo(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup mirrors the other suites.
  }
}
