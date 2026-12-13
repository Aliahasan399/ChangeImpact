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
 * Fixture Repo E (Phase 4): base tree plus two pre-base history commits
 * that co-change `src/feature.ts` and `tests/cochange.test.ts` (c3
 * restores the exact base contents, so base→head diff stays clean while
 * Tier 4 co-change counts accumulate 3). Head tree changes the util
 * signature, deletes an exported legacy symbol, and changes unrelated.
 * Author/committer dates are pinned for reproducible commit OIDs.
 */

export interface FixtureERepo {
  readonly dir: string;
  readonly base: string;
  readonly head: string;
}

const FIXED_GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture E",
  GIT_AUTHOR_EMAIL: "fixture-e@example.com",
  GIT_COMMITTER_NAME: "Fixture E",
  GIT_COMMITTER_EMAIL: "fixture-e@example.com",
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

export function createFixtureERepo(): FixtureERepo {
  const fixtureRoot = fixturePath("fixture-e");
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-fixture-e-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.autocrlf", "false");
  const commit = (message: string): string => {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const write = (rel: string, content: string): void => {
    writeFileSync(path.join(dir, ...rel.split("/")), content);
  };

  materialize(path.join(fixtureRoot, "base"), dir);
  commit("c1");

  // c2: co-change feature + cochange test. Contents are derived from the
  // static base tree (never hardcoded copies that can drift from it).
  const baseFeature = readFileSync(path.join(fixtureRoot, "base", "src", "feature.ts"), "utf8");
  const baseCochange = readFileSync(
    path.join(fixtureRoot, "base", "tests", "cochange.test.ts"),
    "utf8",
  );
  write("src/feature.ts", baseFeature.replace("core() + 1", "core() + 2"));
  write("tests/cochange.test.ts", baseCochange.replace("marker = 1", "marker = 2"));
  commit("c2");

  // c3: co-change back to the exact base contents (tree identical to c1).
  write("src/feature.ts", baseFeature);
  write("tests/cochange.test.ts", baseCochange);
  const base = commit("c3");

  for (const entry of readdirSync(dir)) {
    if (entry !== ".git") {
      rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
  materialize(path.join(fixtureRoot, "head"), dir);
  const head = commit("head");
  return { dir, base, head };
}

export function removeFixtureERepo(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup mirrors the other suites.
  }
}
