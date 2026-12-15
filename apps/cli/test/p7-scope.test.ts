import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanRepository } from "@changeimpact/repo-intel";
import { afterEach, describe, expect, it } from "vitest";
import { executeAnalyze, executeScan } from "../src/index.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

function gitIn(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function createChainRepo(): { dir: string; base: string; head: string } {
  const dir = tempDir("changeimpact-p7-scope-");
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "config", "user.email", "test@example.com");
  gitIn(dir, "config", "user.name", "Test");
  const write = (rel: string, content: string) => {
    const dest = path.join(dir, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  write("src/util.ts", "export function util(): number {\n  return 1;\n}\n");
  write("src/service.ts", 'import { util } from "./util.js";\n\nexport function service(): number {\n  return util();\n}\n');
  write("src/main.ts", 'import { service } from "./service.js";\n\nexport const value = service();\n');
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "base");
  const base = gitIn(dir, "rev-parse", "HEAD");
  write("src/util.ts", "export function util(): number {\n  return 2;\n}\n");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "util body");
  const head = gitIn(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

describe("include/exclude scope (ADR-034 R-C)", () => {
  it("gaps and counts files dropped by include patterns", async () => {
    const dir = tempDir("changeimpact-p7-scan-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(dir, "src/b.ts"), "export const b = 2;\n");
    const manifest = await scanRepository(dir, { include: ["src/a.ts"] });
    expect(manifest.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    const gap = manifest.gaps.find((g) => g.code === "scope-excluded");
    expect(gap).toBeDefined();
    expect(gap?.count).toBeGreaterThanOrEqual(1);
  });

  it("keeps the scope-excluded gap even at maxGaps=1 (priority slot)", async () => {
    const dir = tempDir("changeimpact-p7-cap-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(dir, "src/b.ts"), "export const b = 2;\n");
    writeFileSync(
      path.join(dir, "src/bin.ts"),
      Buffer.concat([Buffer.from([0]), Buffer.from("x")]),
    );
    const manifest = await scanRepository(dir, {
      maxGaps: 1,
      exclude: ["src/b.ts"],
    });
    expect(manifest.gaps.some((g) => g.code === "scope-excluded")).toBe(true);
  });

  it("executeScan honors --exclude from config resolution", async () => {
    const dir = tempDir("changeimpact-p7-scan2-");
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(dir, "src/b.ts"), "export const b = 2;\n");
    const out = path.join(dir, "out.json");
    await executeScan(dir, { format: "json", out, exclude: ["src/b.ts"] });
    const text = readFileSync(out, "utf8");
    expect(text).toContain("src/a.ts");
    expect(text).not.toContain('"path": "src/b.ts"');
    expect(text).toContain("scope-excluded");
  });
});

describe("changed-only projection + fail-on incompleteness (R-B/R-E)", () => {
  it("keeps transitive findings in JSON while projecting text/md output", { timeout: 180_000 }, async () => {
    const repo = createChainRepo();
    const jsonResult = await executeAnalyze(repo.dir, {
      base: repo.base,
      head: repo.head,
      comparison: "direct",
      format: "json",
      changedOnly: true,
    });
    // Full analysis retained: transitive finding on src/main.ts exists.
    expect(
      jsonResult.report.findings.some((f) => f.targetPath === "src/main.ts"),
    ).toBe(true);

    const out = path.join(repo.dir, "report.md");
    const mdResult = await executeAnalyze(repo.dir, {
      base: repo.base,
      head: repo.head,
      comparison: "direct",
      format: "md",
      out,
      changedOnly: true,
    });
    expect(mdResult.report.findings.length).toBeGreaterThan(0);
    const md = readFileSync(out, "utf8");
    // Projected markdown must not present the transitive main.ts finding.
    expect(md).not.toContain("src/main.ts");
  });

  it("fails closed under --fail-on when scope exclusion makes analysis partial", { timeout: 180_000 }, async () => {
    const repo = createChainRepo();
    const gated = await executeAnalyze(repo.dir, {
      base: repo.base,
      head: repo.head,
      comparison: "direct",
      format: "json",
      exclude: ["src/main.ts"],
      failOn: "critical",
    });
    expect(
      gated.report.gaps.some((g) => g.code === "scope-excluded"),
    ).toBe(true);
    expect(gated.report.scan.partial).toBe(true);
    expect(gated.exitCode).toBe(1);

    const ungated = await executeAnalyze(repo.dir, {
      base: repo.base,
      head: repo.head,
      comparison: "direct",
      format: "json",
      exclude: ["src/main.ts"],
    });
    expect(ungated.exitCode).toBe(0);
  });
});
