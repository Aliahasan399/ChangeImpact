import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { resolveGitConfig } from "@changeimpact/core";
import {
  GitRunner,
  mergeBaseAllArgs,
  porcelainStatusArgs,
  rawDiffCommitArgs,
  rawDiffWorktreeArgs,
  type SpawnImpl,
} from "@changeimpact/git-intel";

const A = "a".repeat(40);
const B = "b".repeat(40);
const config = resolveGitConfig({});

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill(): boolean {
    return true;
  }
}

function fakeSpawn(stdoutText: string, code: number): {
  spawnImpl: SpawnImpl;
  calls: Array<readonly string[]>;
} {
  const calls: Array<readonly string[]> = [];
  const spawnImpl: SpawnImpl = (_command, args, _options) => {
    calls.push([...args]);
    const process = new FakeProcess();
    setImmediate(() => {
      const isProbe = args[0] === "version" && (args.length === 1 || args[1] === "--build-options");
      if (isProbe) {
        process.stdout.write(`git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`);
        process.stdout.end();
        process.stderr.end();
        process.emit("close", 0, null);
        return;
      }
      if (stdoutText !== "") process.stdout.write(stdoutText);
      process.stdout.end();
      process.stderr.end();
      process.emit("close", code, null);
    });
    return process as unknown as ChildProcess;
  };
  return { spawnImpl, calls };
}

describe("Stage 2 exact argv builders and allowlist", () => {
  it("builds the exact raw commit-to-commit vector", () => {
    expect(rawDiffCommitArgs(A, B, config)).toEqual([
      "-c", "diff.renameLimit=1000", "diff", "--raw", "-z", "--no-color",
      "--no-ext-diff", "--no-textconv", "--no-abbrev", "--ignore-submodules=none",
      "-M50%", A, B, "--",
    ]);
  });

  it("builds the exact raw commit-to-worktree vector", () => {
    expect(rawDiffWorktreeArgs(A, config)).toEqual([
      "-c", "diff.renameLimit=1000", "diff", "--raw", "-z", "--no-color",
      "--no-ext-diff", "--no-textconv", "--no-abbrev", "--ignore-submodules=none",
      "-M50%", A, "--",
    ]);
  });

  it("adds -C only when copy detection is enabled", () => {
    const args = rawDiffCommitArgs(A, B, resolveGitConfig({ detectCopies: true, copyThreshold: 80 }));
    expect(args).toContain("-C80%");
    expect(args).not.toContain("--find-copies-harder");
    expect(args).not.toContain("--exit-code");
  });

  it("builds the exact porcelain and merge-base vectors", () => {
    expect(porcelainStatusArgs(true)).toEqual([
      "status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--no-renames", "--ignore-submodules=none",
    ]);
    expect(porcelainStatusArgs(false)[3]).toBe("--untracked-files=no");
    expect(mergeBaseAllArgs(A, B)).toEqual(["merge-base", "--all", A, B]);
  });

  it("rejects near-miss argument shapes before spawning", async () => {
    const { spawnImpl } = fakeSpawn("", 0);
    const runner = new GitRunner(os.tmpdir(), { spawnImpl });
    const nearMisses: readonly (readonly string[])[] = [
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignored"],
      ["merge-base", A, B],
      ["merge-base", "--all", A],
      ["merge-base", "--all", A, B, "--extra"],
      rawDiffCommitArgs(A, B, config).filter((part) => part !== "--no-abbrev"),
      [...rawDiffCommitArgs(A, B, config), "--exit-code"],
      ["-c", "diff.renameLimit=1000", "diff", "--raw", "-z", A, B, "--"],
    ];
    for (const args of nearMisses) {
      await expect(runner.run(args)).rejects.toMatchObject({ code: "E_USAGE" });
    }
  });

  it("accepts the exact shapes through run()", async () => {
    const { spawnImpl, calls } = fakeSpawn("", 0);
    const runner = new GitRunner(os.tmpdir(), { spawnImpl });
    for (const args of [
      rawDiffCommitArgs(A, B, config),
      rawDiffWorktreeArgs(A, config),
      porcelainStatusArgs(true),
    ]) {
      await expect(runner.run(args)).resolves.toMatchObject({ exitCode: 0, stdout: expect.any(Buffer) });
    }
    expect(calls.filter((call) => call[0] === "diff" || call[0] === "-c" || call[0] === "status")).toHaveLength(3);
  });

  it("restricts allowed exits to merge-base --all and exposes exit code 1", async () => {
    const { spawnImpl } = fakeSpawn("", 1);
    const runner = new GitRunner(os.tmpdir(), { spawnImpl });
    await expect(
      runner.runWithAllowedExits(porcelainStatusArgs(true), [0, 1]),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      runner.runWithAllowedExits(mergeBaseAllArgs(A, B), [0, 2]),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      runner.runWithAllowedExits(mergeBaseAllArgs(A, B), [0, 1]),
    ).resolves.toMatchObject({ exitCode: 1, stdout: expect.any(Buffer) });
    await expect(runner.run(mergeBaseAllArgs(A, B))).rejects.toMatchObject({ code: "E_GIT" });
  });
});
