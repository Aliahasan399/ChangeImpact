import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "@changeimpact/cli";
import { fixturePath } from "../helpers/repo.js";

const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
const goldenPath = path.resolve(
  process.cwd(),
  "test/golden/basic-summary.json",
);

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      { cwd: process.cwd(), maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const rawCode = (error as NodeJS.ErrnoException | null)?.code;
        const code =
          error === null
            ? 0
            : typeof rawCode === "number"
              ? rawCode
              : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

describe("CLI integration", () => {
  it("runScan produces the same bytes as the CLI JSON output", async () => {
    const direct = await runScan({ root: fixturePath("basic") });
    const golden = await readFile(goldenPath, "utf8");
    const cli = await runCli(["scan", fixturePath("basic"), "--format", "json"]);

    expect(cli.code).toBe(0);
    expect(cli.stdout).toBe(golden);
    expect(`${direct.json}\n`).toBe(golden);
    expect(direct.report.scan.fileCount).toBe(4);
    expect(direct.report.scan.symbolCount).toBeGreaterThan(0);
    expect(direct.report.scan.gapCount).toBe(0);
  });

  it("repeated scans are byte-identical", async () => {
    const first = await runScan({ root: fixturePath("basic") });
    const second = await runScan({ root: fixturePath("basic") });
    expect(first.json).toBe(second.json);
  });

  it("does not emit future-stage fields", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const parsed = JSON.parse(result.json) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty("risk");
    expect(parsed).not.toHaveProperty("impact");
    expect(parsed).not.toHaveProperty("diff");
    expect(parsed).not.toHaveProperty("testRecommendation");
  });

  it("returns exit code 2 for an invalid repository or format", async () => {
    const missing = await runCli([
      "scan",
      path.resolve(process.cwd(), "fixtures/does-not-exist"),
    ]);
    expect(missing.code).toBe(2);

    const badFormat = await runCli([
      "scan",
      fixturePath("basic"),
      "--format",
      "yaml",
    ]);
    expect(badFormat.code).toBe(2);
  });

  it("returns exit code 3 when a hard limit is exceeded", async () => {
    const result = await runCli([
      "scan",
      fixturePath("basic"),
      "--format",
      "json",
      "--max-files",
      "1",
    ]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("File count exceeds");
  });

  it("writes JSON to a requested output file", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "changeimpact-cli-"));
    const outPath = path.join(outDir, "report.json");
    try {
      const result = await runCli([
        "scan",
        fixturePath("basic"),
        "--format",
        "json",
        "--out",
        outPath,
      ]);
      expect(result.code).toBe(0);
      const written = await readFile(outPath, "utf8");
      expect(written).toBe(await readFile(goldenPath, "utf8"));
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
