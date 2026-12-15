import http from "node:http";
import https from "node:https";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installNoNetworkGuard } from "../src/no-network.js";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

describe("--no-network guard", () => {
  it("blocks fetch and http/https clients with E_NO_NETWORK", async () => {
    restore = installNoNetworkGuard().restore;
    await expect(fetch("http://127.0.0.1:9/")).rejects.toMatchObject({
      code: "E_NO_NETWORK",
    });
    expect(() => http.get("http://127.0.0.1:9/")).toThrowError(
      expect.objectContaining({ code: "E_NO_NETWORK" }),
    );
    expect(() => https.get("https://127.0.0.1:9/")).toThrowError(
      expect.objectContaining({ code: "E_NO_NETWORK" }),
    );
  });

  it("restores originals on restore()", async () => {
    const originalFetch = globalThis.fetch;
    const guard = installNoNetworkGuard();
    expect(globalThis.fetch).not.toBe(originalFetch);
    guard.restore();
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it("spawned CLI analyzes a local repository under --no-network offline", { timeout: 180_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-nn-"));
    try {
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, { cwd: dir, shell: false, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
        return r.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(dir, "src/b.ts"), 'import { a } from "./a.js";\nexport const b = a;\n');
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(path.join(dir, "src/a.ts"), "export const a = 2;\n");
      git("add", "-A");
      git("commit", "-qm", "change");
      const head = git("rev-parse", "HEAD");

      const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
      const run = spawnSync(
        process.execPath,
        [
          cliPath, "analyze", dir,
          "--base", base, "--head", head,
          "--format", "json", "--no-network",
        ],
        { shell: false, encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('"schemaVersion": "1.1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
