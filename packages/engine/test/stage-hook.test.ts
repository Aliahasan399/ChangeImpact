import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANALYSIS_STAGES,
  runChangeAnalysis,
  type AnalysisStage,
} from "../src/index.js";

let dir: string;
let baseSha: string;
let headSha: string;

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Stage Hook Test",
      GIT_AUTHOR_EMAIL: "stage-hook@example.invalid",
      GIT_COMMITTER_NAME: "Stage Hook Test",
      GIT_COMMITTER_EMAIL: "stage-hook@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-stage-hook-"));
  git(dir, "init", "-q");
  await fs.writeFile(
    path.join(dir, "a.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  await fs.writeFile(
    path.join(dir, "b.ts"),
    `import { a } from "./a.js";\nexport const b = a + 1;\n`,
    "utf8",
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "head");
  const readSha = (ref: string): string =>
    spawnSync("git", ["rev-parse", ref], {
      cwd: dir,
      shell: false,
      encoding: "utf8",
    }).stdout.trim();
  baseSha = readSha("HEAD~1");
  headSha = readSha("HEAD");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("onStage hook (ADR-033 R-A)", () => {
  it("emits every stage in order and awaits async hooks", { timeout: 120_000 }, async () => {
    const seen: AnalysisStage[] = [];
    const result = await runChangeAnalysis({
      root: dir,
      base: baseSha,
      head: headSha,
      comparison: "direct",
      onStage: async (stage) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        seen.push(stage);
      },
    });
    expect(result.analysisId).toMatch(/^[a-f0-9]{64}$/u);
    expect(seen).toEqual([...ANALYSIS_STAGES]);
  });

  it("hook failures fail the analysis (no silent swallow)", { timeout: 120_000 }, async () => {
    await expect(
      runChangeAnalysis({
        root: dir,
        base: baseSha,
        head: headSha,
        comparison: "direct",
        onStage: () => {
          throw new Error("observer exploded");
        },
      }),
    ).rejects.toThrow("observer exploded");
  });
});
