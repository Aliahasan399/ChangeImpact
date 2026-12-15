import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  executeAnalyze,
  executeChanges,
  executeScan,
  runScan,
} from "@changeimpact/cli";
import { parseChangeReport, parseImpactReport } from "@changeimpact/report";
import {
  formatChangeSummary,
  formatImpactSummary,
  formatSummary,
} from "../src/format.js";
import { fixturePath } from "../../../test/helpers/repo.js";
import {
  createFixtureCRepo,
  removeFixtureCRepo,
} from "../../../test/helpers/fixture-c.js";

describe("CLI formatting and usage", () => {
  it("renders a useful human summary", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const text = formatSummary(result.report, "report.json");

    expect(text).toContain("Files: 4 (1 test)");
    expect(text).toContain("Symbols:");
    expect(text).toContain("Edges:");
    expect(text).toContain("Languages: ts=4");
    expect(text).toContain("Output: report.json");
  });

  it("renders top gaps when present", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const text = formatSummary({
      ...result.report,
      gaps: [
        ...result.report.gaps,
        {
          code: "unsupported-file",
          detail: "Unsupported file extension .md.",
          count: 2,
          filePath: "README.md",
        },
      ],
    });

    expect(text).toContain("Top gaps:");
    expect(text).toContain("unsupported-file (2) README.md");
  });

  it("rejects an unsupported format before scanning", async () => {
    await expect(
      executeScan(fixturePath("basic"), { format: "yaml" }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});

describe("changes command (M2-7)", () => {
  it("builds a valid change report for fixture C (json)", { timeout: 120_000 }, async () => {
    const repo = createFixtureCRepo();
    try {
      const { report, json } = await executeChanges(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
      });
      expect(parseChangeReport(JSON.parse(json) as unknown)).toEqual(report);
      expect(report.scan.fileChangeCount).toBe(7);
      expect(report.scan.symbolChangeCount).toBe(10);
      expect(report.files.map((f) => f.kind)).toContain("renamed");
      // No host paths or source content in the serialized report.
      expect(json).not.toContain(repo.dir);
      expect(json).not.toContain("return a + b");
    } finally {
      removeFixtureCRepo(repo.dir);
    }
  });

  it("renders a text summary and writes --out", { timeout: 120_000 }, async () => {
    const repo = createFixtureCRepo();
    try {
      const out = `${repo.dir}/change-report.json`;
      const { report } = await executeChanges(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
        out,
      });
      const written = parseChangeReport(
        JSON.parse(readFileSync(out, "utf8")) as unknown,
      );
      expect(written).toEqual(report);

      const text = formatChangeSummary(report, "out.json");
      expect(text).toContain("Files changed: 7");
      expect(text).toContain("renamed src/old-name.ts -> src/new-name.ts");
      expect(text).toContain("Symbol changes:");
      expect(text).toContain("mode-only-change (1) src/run.ts");
    } finally {
      removeFixtureCRepo(repo.dir);
    }
  });

  it("runs end-to-end through the built CLI binary", { timeout: 120_000 }, async () => {
    const repo = createFixtureCRepo();
    try {
      const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
      const run = spawnSync(
        process.execPath,
        [
          cliPath,
          "changes",
          repo.dir,
          "--base",
          repo.base,
          "--head",
          repo.head,
          "--comparison",
          "direct",
          "--format",
          "json",
        ],
        { shell: false, encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      const report = parseChangeReport(JSON.parse(run.stdout) as unknown);
      expect(report.scan.fileChangeCount).toBe(7);
      expect(report.schemaVersion).toBe("1.0");
    } finally {
      removeFixtureCRepo(repo.dir);
    }
  });

  it("validates options before running analysis", async () => {
    await expect(executeChanges(fixturePath("basic"), {})).rejects.toMatchObject({
      code: "E_USAGE",
    });
    await expect(
      executeChanges(fixturePath("basic"), { base: "HEAD", format: "yaml" }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeChanges(fixturePath("basic"), {
        base: "HEAD",
        comparison: "sideways",
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeChanges(fixturePath("basic"), {
        base: "HEAD",
        head: "HEAD",
        worktree: true,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});

function gitIn(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function createChainRepo(): { dir: string; base: string; head: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-analyze-"));
  gitIn(dir, "init", "-q");
  gitIn(dir, "config", "user.email", "test@example.com");
  gitIn(dir, "config", "user.name", "Test");
  const write = (rel: string, content: string) => {
    const dest = path.join(dir, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  write("src/util.ts", "export function util(): number {\n  return 1;\n}\n");
  write(
    "src/service.ts",
    "import { util } from \"./util.js\";\n\nexport function service(): number {\n  return util();\n}\n",
  );
  write(
    "src/main.ts",
    "import { service } from \"./service.js\";\n\nexport const value = service();\n",
  );
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "base");
  const base = gitIn(dir, "rev-parse", "HEAD");
  write("src/util.ts", "export function util(): number {\n  return 2;\n}\n");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "util body");
  const head = gitIn(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

describe("analyze command (M3-3)", () => {
  it("builds a valid impact report with findings and evidence", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    try {
      const { report, json } = await executeAnalyze(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
      });
      expect(parseImpactReport(JSON.parse(json) as unknown)).toEqual(report);
      expect(report.tool.phase).toBe("impact-analysis");
      expect(report.scan.findingCount).toBeGreaterThan(0);
      expect(report.scan.partial).toBe(false);
      const classifications = new Set(report.findings.map((f) => f.classification));
      expect(classifications.has("direct")).toBe(true);
      expect(classifications.has("transitive")).toBe(true);
      // Every finding has at least one resolvable evidence row.
      const evidenceIds = new Set(report.evidence.map((e) => e.id));
      for (const finding of report.findings) {
        for (const ref of finding.evidenceRefs) expect(evidenceIds.has(ref)).toBe(true);
      }
      expect(json).not.toContain(repo.dir);
      expect(json).not.toContain("return 2");
      const text = formatImpactSummary(report);
      expect(text).toContain("impact analysis");
      expect(text).toContain("direct=");
      expect(text).toContain("src/service.ts");
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end through the built CLI binary", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    try {
      const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
      const run = spawnSync(
        process.execPath,
        [
          cliPath,
          "analyze",
          repo.dir,
          "--base",
          repo.base,
          "--head",
          repo.head,
          "--comparison",
          "direct",
          "--format",
          "json",
        ],
        { shell: false, encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      const report = parseImpactReport(JSON.parse(run.stdout) as unknown);
      expect(report.scan.findingCount).toBeGreaterThan(0);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("supports --format md, --coverage, and --fail-on exit codes", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    try {
      const out = `${repo.dir}/report.md`;
      const mdResult = await executeAnalyze(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "md",
        out,
      });
      expect(mdResult.report.schemaVersion).toBe("1.1");
      const md = readFileSync(out, "utf8");
      expect(md).toContain("# ChangeImpact analysis");
      expect(md).toContain("## Risk by finding");
      expect(md).toContain("## Recommended tests");
      expect(md).not.toContain(repo.dir);

      const low = await executeAnalyze(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
        failOn: "low",
      });
      expect(low.report.riskAssessments.length).toBeGreaterThan(0);
      expect(low.exitCode).toBe(1);

      const critical = await executeAnalyze(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
        failOn: "critical",
      });
      // ADR-034 R-E: --fail-on also fails closed on partial/unassessed.
      const assessedIds = new Set(
        critical.report.riskAssessments.map((a) => a.findingId),
      );
      const incomplete =
        critical.report.scan.partial ||
        critical.report.findings.some((f) => !assessedIds.has(f.id));
      expect(critical.exitCode).toBe(
        incomplete ||
          critical.report.riskAssessments.some((a) => a.band === "critical")
          ? 1
          : 0,
      );

      const coveragePath = `${repo.dir}/coverage.json`;
      writeFileSync(
        coveragePath,
        JSON.stringify({
          [`${repo.dir.replaceAll("\\", "/")}/src/service.ts`]: {
            statementMap: {
              "0": { start: { line: 3, column: 0 }, end: { line: 3, column: 8 } },
              "1": { start: { line: 4, column: 0 }, end: { line: 4, column: 12 } },
            },
            s: { "0": 1, "1": 1 },
            fnMap: {},
            f: {},
            branchMap: {},
            b: {},
          },
        }),
      );
      const covered = await executeAnalyze(repo.dir, {
        base: repo.base,
        head: repo.head,
        comparison: "direct",
        format: "json",
        coverage: coveragePath,
      });
      expect(covered.report.coverage.status).toBe("valid");
      expect(covered.report.scan.coverageStatus).toBe("valid");

      await expect(
        executeAnalyze(repo.dir, { base: repo.base, coverage: `${repo.dir}/nope.json` }),
      ).rejects.toMatchObject({ code: "E_REPO_NOT_FOUND" });
      await expect(
        executeAnalyze(repo.dir, { base: repo.base, failOn: "severe" }),
      ).rejects.toMatchObject({ code: "E_USAGE" });
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("propagates --fail-on exit 1 through the spawned binary", { timeout: 120_000 }, async () => {
    const repo = createChainRepo();
    try {
      const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
      const spawnAnalyze = (extra: string[]) =>
        spawnSync(
          process.execPath,
          [
            cliPath,
            "analyze",
            repo.dir,
            "--base",
            repo.base,
            "--head",
            repo.head,
            "--comparison",
            "direct",
            "--format",
            "json",
            ...extra,
          ],
          { shell: false, encoding: "utf8" },
        );
      const met = spawnAnalyze(["--fail-on", "low"]);
      expect(met.status).toBe(1);
      expect(met.stderr).toContain("Risk threshold met");
      const plain = spawnAnalyze([]);
      expect(plain.status).toBe(0);
      const proto = spawnAnalyze(["--fail-on", "constructor"]);
      expect(proto.status).toBe(2);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it("validates options before running analysis", async () => {
    await expect(executeAnalyze(fixturePath("basic"), {})).rejects.toMatchObject({
      code: "E_USAGE",
    });
    await expect(
      executeAnalyze(fixturePath("basic"), { base: "HEAD", format: "yaml" }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});
