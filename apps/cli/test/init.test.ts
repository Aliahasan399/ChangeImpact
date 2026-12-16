import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCliConfigFile } from "../src/cli-config.js";
import { executeInit, renderGithubActionsWorkflow } from "../src/init.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-init-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("changeimpact init", () => {
  it("creates a valid minimal JSON config in an empty directory", async () => {
    const dir = tempDir();
    const lines: string[] = [];
    const result = await executeInit(dir, { print: (t) => lines.push(t) });
    expect(result.created).toEqual(["changeimpact.config.json"]);
    const config = await loadCliConfigFile(
      path.join(dir, "changeimpact.config.json"),
    );
    expect(config.failOn).toBe("high");
    expect(lines.join("")).toContain("changeimpact.config.json");
  });

  it("refuses to overwrite without --force and preserves existing content", async () => {
    const dir = tempDir();
    const file = path.join(dir, "changeimpact.config.json");
    writeFileSync(file, '{"failOn":"low"}\n');
    await expect(executeInit(dir)).rejects.toMatchObject({ code: "E_USAGE" });
    expect(readFileSync(file, "utf8")).toBe('{"failOn":"low"}\n');
    await executeInit(dir, { force: true, print: () => undefined });
    expect(readFileSync(file, "utf8")).toContain('"failOn": "high"');
  });

  it("writes a statically-parseable TypeScript config with --ts", async () => {
    const dir = tempDir();
    await executeInit(dir, { ts: true, print: () => undefined });
    const config = await loadCliConfigFile(
      path.join(dir, "changeimpact.config.ts"),
    );
    expect(config.failOn).toBe("high");
  });

  it("writes the pinned GitHub Actions workflow only on request", async () => {
    const dir = tempDir();
    await executeInit(dir, {
      githubActions: true,
      githubActionsRef: "a".repeat(40),
      print: () => undefined,
    });
    const workflow = readFileSync(
      path.join(dir, ".github/workflows/changeimpact.yml"),
      "utf8",
    );
    expect(workflow).toContain("on: pull_request");
    expect(workflow).not.toContain("pull_request_target");
    expect(workflow).toContain("contents: read");
    expect(workflow).not.toContain("contents: write");
    expect(workflow).toContain(`ref: ${"a".repeat(40)}`);
    expect(workflow).toContain("--fail-on high");
    expect(workflow).toContain("--no-network");
    expect(workflow).not.toContain("secrets.");
  });

  it("workflow template uses pull_request and a full-length pin by default", () => {
    const rendered = renderGithubActionsWorkflow("b".repeat(40));
    expect(rendered).toContain("pull_request");
    expect(rendered).not.toContain("pull_request_target");
    expect(rendered).toContain("b".repeat(40));
  });

  it("preflights workflow conflicts and ref shape before writing anything", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(
      path.join(dir, ".github/workflows/changeimpact.yml"),
      "name: keep-me\n",
    );
    await expect(
      executeInit(dir, { githubActions: true, print: () => undefined }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    expect(existsSync(path.join(dir, "changeimpact.config.json"))).toBe(false);

    const dir2 = tempDir();
    await expect(
      executeInit(dir2, {
        githubActions: true,
        githubActionsRef: "main",
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    expect(existsSync(path.join(dir2, "changeimpact.config.json"))).toBe(false);
  });

  it("--ts --force removes a stale JSON config so discovery follows the TS starter", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "changeimpact.config.json"),
      '{"failOn":"low"}\n',
    );
    await executeInit(dir, { ts: true, force: true, print: () => undefined });
    expect(existsSync(path.join(dir, "changeimpact.config.json"))).toBe(false);
    const config = await loadCliConfigFile(
      path.join(dir, "changeimpact.config.ts"),
    );
    expect(config.failOn).toBe("high");
  });

  it("refuses to follow symlinked components out of the target directory", async () => {
    const dir = tempDir();
    const outside = tempDir();
    try {
      symlinkSync(outside, path.join(dir, ".github"), "junction");
    } catch {
      return; // platform without symlink permission: confinement untestable here
    }
    await expect(
      executeInit(dir, { githubActions: true, print: () => undefined }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    expect(existsSync(path.join(outside, "workflows", "changeimpact.yml"))).toBe(false);
    expect(existsSync(path.join(dir, "changeimpact.config.json"))).toBe(false);
  });

  it("runs end-to-end through the built CLI binary", { timeout: 120_000 }, async () => {
    const dir = tempDir();
    const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
    const run = spawnSync(process.execPath, [cliPath, "init", dir], {
      shell: false,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(existsSync(path.join(dir, "changeimpact.config.json"))).toBe(true);
    const again = spawnSync(process.execPath, [cliPath, "init", dir], {
      shell: false,
      encoding: "utf8",
    });
    expect(again.status).toBe(2);
  });
});
