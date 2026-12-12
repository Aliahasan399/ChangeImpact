import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runChangeAnalysis } from "@changeimpact/engine";

/**
 * M3-1/M3-2 integration: `runChangeAnalysis` seeds impact traversal from
 * changed head symbols/files and reports direct/transitive dependents
 * with evidence paths over the real head graph.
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

function initRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-impact-"));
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

describe("impact traversal integration (M3-1/M3-2)", () => {
  it("reports direct and transitive dependents of a changed symbol", { timeout: 120_000 }, async () => {
    const dir = initRepo();
    write(dir, "src/util.ts", "export function util(): number {\n  return 1;\n}\n");
    write(
      dir,
      "src/service.ts",
      "import { util } from \"./util.js\";\n\nexport function service(): number {\n  return util();\n}\n",
    );
    write(
      dir,
      "src/main.ts",
      "import { service } from \"./service.js\";\n\nexport const value = service();\n",
    );
    const base = commitAll(dir, "base");
    write(dir, "src/util.ts", "export function util(): number {\n  return 2;\n}\n");
    const head = commitAll(dir, "util body");

    const result = await runChangeAnalysis({
      root: dir,
      base,
      head,
      comparison: "direct",
    });
    const findings = result.impact.findings;
    const byPath = new Map(findings.map((f) => [`${f.targetType}:${f.targetPath}`, f]));

    // Symbol-level: service() calls util() (direct), main's value uses
    // service() (transitive through the service symbol).
    const serviceSymbol = findings.find(
      (f) => f.targetType === "symbol" && f.targetPath === "src/service.ts",
    );
    expect(serviceSymbol).toMatchObject({
      classification: "direct",
      depth: 1,
      certainty: "confirmed",
    });
    expect(serviceSymbol?.evidencePath).toHaveLength(1);

    const mainSymbol = findings.find(
      (f) => f.targetType === "symbol" && f.targetPath === "src/main.ts",
    );
    expect(mainSymbol).toMatchObject({ classification: "transitive", depth: 2 });
    expect(mainSymbol?.evidencePath).toHaveLength(2);

    // File-level dependents are also reported (importers of changed files).
    expect(byPath.get("file:src/service.ts")).toMatchObject({ classification: "direct" });
    expect(byPath.get("file:src/main.ts")).toMatchObject({ classification: "transitive" });

    // Every finding cites evidence that resolves to retained evidence rows.
    const evidenceIds = new Set(result.impact.evidence.map((e) => e.id));
    for (const finding of findings) {
      expect(finding.evidenceRefs.length).toBeGreaterThan(0);
      for (const ref of finding.evidenceRefs) expect(evidenceIds.has(ref)).toBe(true);
      expect(finding.confidence).toBeGreaterThan(0);
    }
    expect(result.impact.stats.partial).toBe(false);
  });

  it("traverses barrels (re-export) and aliases", { timeout: 120_000 }, async () => {
    const dir = initRepo();
    write(
      dir,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          baseUrl: ".",
          paths: { "@app/index": ["./src/index.ts"] },
        },
      }),
    );
    write(dir, "src/util.ts", "export function util(): number {\n  return 1;\n}\n");
    write(dir, "src/index.ts", "export { util } from \"./util.js\";\n");
    write(
      dir,
      "src/app.ts",
      "import { util } from \"@app/index\";\n\nexport const value = util();\n",
    );
    const base = commitAll(dir, "base");
    write(dir, "src/util.ts", "export function util(): number {\n  return 3;\n}\n");
    const head = commitAll(dir, "util body");

    const result = await runChangeAnalysis({
      root: dir,
      base,
      head,
      comparison: "direct",
    });
    const findings = result.impact.findings;
    const indexFinding = findings.find(
      (f) => f.targetType === "file" && f.targetPath === "src/index.ts",
    );
    expect(indexFinding).toMatchObject({ classification: "direct", depth: 1 });
    const appFinding = findings.find((f) => f.targetPath === "src/app.ts");
    expect(appFinding).toMatchObject({ classification: "transitive" });
    expect(appFinding?.depth).toBeGreaterThanOrEqual(2);
    // At least one evidence hop is the barrel re-export.
    const kinds = result.impact.evidence.map((e) => e.kind);
    expect(kinds).toContain("export-declaration");
  });

  it("reports no findings for an unchanged comparison", { timeout: 120_000 }, async () => {
    const dir = initRepo();
    write(dir, "src/a.ts", "export const a = 1;\n");
    const base = commitAll(dir, "base");
    const result = await runChangeAnalysis({
      root: dir,
      base,
      head: base,
      comparison: "direct",
    });
    expect(result.impact.findings).toEqual([]);
    expect(result.impact.stats.seedCount).toBe(0);
  });
});
