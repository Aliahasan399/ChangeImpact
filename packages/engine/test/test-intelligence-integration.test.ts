import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runChangeAnalysis } from "@changeimpact/engine";

/**
 * P4-1 integration over real Git history: Tier 1 symbol mapping from a
 * Vitest test, Tier 4 co-change mapping, framework detection, and
 * honest test-gap emission — through the public engine API.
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

function write(dir: string, relative: string, content: string): void {
  const dest = path.join(dir, ...relative.split("/"));
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, content);
}

interface ChainRepo {
  dir: string;
  base: string;
  head: string;
}

function createChainRepo(): ChainRepo {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-testintel-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  const commit = (message: string): string => {
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
    return git(dir, "rev-parse", "HEAD");
  };

  write(dir, "src/core.ts", "export function core(): number {\n  return 1;\n}\n");
  write(
    dir,
    "src/mid.ts",
    "import { core } from \"./core.js\";\nexport function mid(): number {\n  return core() + 1;\n}\n",
  );
  write(
    dir,
    "src/service.ts",
    "import { mid } from \"./mid.js\";\nexport function service(): number {\n  return mid() + 1;\n}\n",
  );
  write(
    dir,
    "src/service.test.ts",
    "import { describe, it, expect } from \"vitest\";\nimport { service } from \"./service.js\";\n\ndescribe(\"service\", () => {\n  it(\"adds\", () => {\n    expect(service()).toBe(3);\n  });\n});\n",
  );
  write(dir, "tests/cochange.test.ts", "export const marker = 1;\n");
  write(dir, "src/unrelated.ts", "export function unrelated(): number {\n  return 1;\n}\n");
  commit("c1");

  // Two history commits co-changing mid + its cochange test.
  write(
    dir,
    "src/mid.ts",
    "import { core } from \"./core.js\";\nexport function mid(): number {\n  return core() + 2;\n}\n",
  );
  write(dir, "tests/cochange.test.ts", "export const marker = 2;\n");
  commit("c2");
  write(
    dir,
    "src/mid.ts",
    "import { core } from \"./core.js\";\nexport function mid(): number {\n  return core() + 3;\n}\n",
  );
  write(dir, "tests/cochange.test.ts", "export const marker = 3;\n");
  const base = commit("c3");

  // Head: change core (seeds mid/service findings) and unrelated body.
  write(dir, "src/core.ts", "export function core(): number {\n  return 10;\n}\n");
  write(dir, "src/unrelated.ts", "export function unrelated(): number {\n  return 2;\n}\n");
  const head = commit("head");
  return { dir, base, head };
}

describe("test intelligence integration (P4-1)", () => {
  it("maps Tier 1 (vitest symbol), Tier 4 (co-change), and honest gaps", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    const result = await runChangeAnalysis({
      root: repo.dir,
      base: repo.base,
      head: repo.head,
      comparison: "direct",
    });
    const intel = result.testIntelligence;

    const serviceTest = intel.testFiles.find((t) => t.path === "src/service.test.ts");
    expect(serviceTest).toMatchObject({ framework: "vitest" });
    expect(serviceTest?.detectionReasons).toContain("import:vitest+call:describe");
    expect(serviceTest?.declarations).toContain("service");
    expect(serviceTest?.rawPath?.display).toBe("src/service.test.ts");
    const cochangeTest = intel.testFiles.find((t) => t.path === "tests/cochange.test.ts");
    expect(cochangeTest?.framework).toBe("unknown");
    expect(cochangeTest?.detectionReasons).toContain("path:test-directory");

    const byTarget = new Map(
      intel.recommendations.map((r) => [`${r.targetType}:${r.targetPath}:${r.testPath}`, r]),
    );
    // Tier 1 symbol-level for the service symbol finding via the vitest file.
    const tier1 = [...byTarget.values()].find(
      (r) => r.tier === 1 && r.targetPath === "src/service.ts" && r.targetType === "symbol",
    );
    expect(tier1).toMatchObject({
      basis: "symbol-reference",
      certainty: "confirmed",
      testPath: "src/service.test.ts",
    });

    // Tier 4 co-change for the mid finding (cochanges with tests/cochange.test.ts).
    const tier4 = [...byTarget.values()].find(
      (r) => r.tier === 4 && r.targetPath === "src/mid.ts",
    );
    expect(tier4).toMatchObject({
      certainty: "inferred",
      confidence: 0.4,
      testPath: "tests/cochange.test.ts",
    });
    expect(tier4?.cochangeCount).toBeGreaterThanOrEqual(2);

    // Test gaps: mid findings have only weak (Tier 4) mapping; service
    // symbol finding is strong (Tier 1 symbol) so it has no gap row.
    const gapTargets = new Set(intel.testGaps.map((g) => `${g.targetType}:${g.targetPath}`));
    expect(gapTargets.has("file:src/mid.ts")).toBe(true);
    expect(gapTargets.has("symbol:src/service.ts")).toBe(false);
    for (const gap of intel.testGaps) {
      expect(gap.coverageState).toBe("not-provided");
    }
    expect(intel.gaps.some((g) => g.code === "history-unavailable")).toBe(false);
  });

  it("is deterministic across runs", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    const options = {
      root: repo.dir,
      base: repo.base,
      head: repo.head,
      comparison: "direct" as const,
    };
    const first = await runChangeAnalysis(options);
    const second = await runChangeAnalysis(options);
    expect(second.testIntelligence).toEqual(first.testIntelligence);
    expect(second.impact).toEqual(first.impact);
  });
});
