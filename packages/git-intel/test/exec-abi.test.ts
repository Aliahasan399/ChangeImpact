import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  assertGitExecutable,
  catFileBatchCheckArgs,
  diffPairsArgs,
  parseGitBuildOptions,
  resolveGitExecutable,
  versionBuildOptionsArgs,
  type SpawnImpl,
} from "@changeimpact/git-intel";
import { ChangeImpactError } from "@changeimpact/core";

function buildOptions(
  version: string,
  sizeofLong: number | string,
  sizeofSizeT: number | string,
): string {
  return `git version ${version}\ncpu: x86_64\nsizeof-long: ${sizeofLong}\nsizeof-size_t: ${sizeofSizeT}\ndefault-hash: sha1\n`;
}

function expectUnsupported(fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ChangeImpactError);
    expect((error as ChangeImpactError).code).toBe("E_GIT_UNSUPPORTED");
    return;
  }
  throw new Error("expected E_GIT_UNSUPPORTED");
}

class ProbeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill(): boolean {
    return true;
  }
}

function probeSpawn(output: string, code = 0): { spawnImpl: SpawnImpl; calls: string[][] } {
  const calls: string[][] = [];
  const spawnImpl: SpawnImpl = (_command, args) => {
    calls.push([...args]);
    const child = new ProbeProcess();
    setImmediate(() => {
      if (output !== "") child.stdout.write(output);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", code, null);
    });
    return child as unknown as ChildProcess;
  };
  return { spawnImpl, calls };
}

describe("parseGitBuildOptions strict grammar and floors", () => {
  it("accepts Windows at-floor with sizeof-long 4 and 8", () => {
    expect(parseGitBuildOptions(buildOptions("2.55.0.windows.3", 4, 8), "win32")).toMatchObject({
      version: "2.55.0",
      major: 2,
      minor: 55,
      patch: 0,
      sizeofLong: 4,
      sizeofSizeT: 8,
    });
    expect(parseGitBuildOptions(buildOptions("2.56.1", 8, 8), "win32").sizeofLong).toBe(8);
  });

  it("rejects Windows below-floor versions numerically", () => {
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.54.9", 8, 8), "win32"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.9.0", 8, 8), "win32"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("1.99.99", 4, 8), "win32"));
  });

  it("enforces Linux floor and ABI rules", () => {
    expect(parseGitBuildOptions(buildOptions("2.50.0", 8, 8), "linux").minor).toBe(50);
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.49.9", 8, 8), "linux"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.50.0", 4, 8), "linux"));
  });

  it("rejects unsupported ABI combinations on every platform", () => {
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.55.0", 8, 4), "win32"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.55.0", 2, 8), "win32"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.50.0", 8, 4), "linux"));
    expectUnsupported(() => parseGitBuildOptions(buildOptions("2.55.0", 8, 8), "darwin"));
  });

  it("rejects missing, duplicate, and malformed ABI fields", () => {
    expectUnsupported(() =>
      parseGitBuildOptions("git version 2.55.0\nsizeof-size_t: 8\n", "win32"),
    );
    expectUnsupported(() =>
      parseGitBuildOptions(
        "git version 2.55.0\nsizeof-long: 4\nsizeof-long: 4\nsizeof-size_t: 8\n",
        "win32",
      ),
    );
    expectUnsupported(() =>
      parseGitBuildOptions(
        "git version 2.55.0\nsizeof-long: four\nsizeof-size_t: 8\n",
        "win32",
      ),
    );
    expectUnsupported(() =>
      parseGitBuildOptions(
        "git version 2.55.0\nsizeof-long:4\nsizeof-size_t: 8\n",
        "win32",
      ),
    );
    expectUnsupported(() =>
      parseGitBuildOptions(
        "git version 2.55.0\nsizeof-long: 4\nsizeof-size_t: 8\nsizeof-size_t: 8\n",
        "win32",
      ),
    );
  });

  it("rejects malformed version lines and empty output", () => {
    expectUnsupported(() => parseGitBuildOptions("", "win32"));
    expectUnsupported(() => parseGitBuildOptions("git version two\n", "win32"));
    expectUnsupported(() => parseGitBuildOptions("git version 2.55\n", "win32"));
    expectUnsupported(() => parseGitBuildOptions("not git at all\n", "win32"));
  });
});

describe("assertGitExecutable probe, floors, and cache", () => {
  it("probes with --build-options and returns parsed info", async () => {
    const { spawnImpl, calls } = probeSpawn(buildOptions("2.55.0.windows.3", 4, 8));
    const info = await assertGitExecutable("git", spawnImpl, 1000, "win32");
    expect(info).toMatchObject({ version: "2.55.0", sizeofLong: 4, sizeofSizeT: 8 });
    expect(calls).toEqual([["version", "--build-options"]]);
  });

  it("caches by probe-output hash: identical output reuses the verdict object", async () => {
    const { spawnImpl } = probeSpawn(buildOptions("9.9.9", 8, 8));
    const first = await assertGitExecutable("git", spawnImpl, 1000, "win32");
    const second = await assertGitExecutable("git", spawnImpl, 1000, "win32");
    expect(second).toBe(first);
  });

  it("freezes the cached verdict so callers cannot poison later consumers (F1)", async () => {
    const { spawnImpl } = probeSpawn(buildOptions("9.9.10", 8, 8));
    const first = await assertGitExecutable("git", spawnImpl, 1000, "win32");
    expect(Object.isFrozen(first)).toBe(true);
    try {
      (first as { major: number }).major = 999;
    } catch {
      // Strict-mode modules throw on frozen assignment; either way the
      // cached value must remain unchanged below.
    }
    const second = await assertGitExecutable("git", spawnImpl, 1000, "win32");
    expect(second).toBe(first);
    expect(second.major).toBe(9);
  });

  it("does not inherit a stale verdict when probe output changes", async () => {
    let output = buildOptions("9.9.9", 8, 8);
    const spawnImpl: SpawnImpl = () => {
      const child = new ProbeProcess();
      setImmediate(() => {
        child.stdout.write(output);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    };
    await expect(assertGitExecutable("git", spawnImpl, 1000, "win32")).resolves.toMatchObject({
      version: "9.9.9",
    });
    output = buildOptions("2.40.0", 8, 8);
    await expect(assertGitExecutable("git", spawnImpl, 1000, "win32")).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("rejects a nonzero probe exit as unsupported", async () => {
    const { spawnImpl } = probeSpawn(buildOptions("2.55.0", 8, 8), 129);
    await expect(assertGitExecutable("git", spawnImpl, 1000, "win32")).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("rejects below-floor and malformed probe output as unsupported", async () => {
    const below = probeSpawn(buildOptions("2.40.0", 8, 8));
    await expect(assertGitExecutable("git", below.spawnImpl, 1000, "win32")).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
    const malformed = probeSpawn("hello\n");
    await expect(assertGitExecutable("git", malformed.spawnImpl, 1000, "win32")).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });
});

describe("resolveGitExecutable canonical identity", () => {
  it("canonicalizes an explicit executable path via realpath", () => {
    expect(resolveGitExecutable(process.execPath)).toBe(realpathSync(process.execPath));
  });

  it("canonicalizes a symlinked explicit path to its target", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-link-"));
    try {
      const link = path.join(dir, process.platform === "win32" ? "git-link.exe" : "git-link");
      try {
        symlinkSync(process.execPath, link);
      } catch {
        return; // symlink privileges unavailable on this host; canonical path case above covers realpath.
      }
      expect(resolveGitExecutable(link)).toBe(realpathSync(process.execPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects relative, missing, and batch-file explicit paths", () => {
    expect(() => resolveGitExecutable("git")).toThrow(
      expect.objectContaining({ code: "E_GIT_NOT_FOUND" }),
    );
    expect(() => resolveGitExecutable(path.join(os.tmpdir(), "definitely-missing-git-xyz"))).toThrow(
      expect.objectContaining({ code: "E_GIT_NOT_FOUND" }),
    );
    if (process.platform === "win32") {
      expect(() => resolveGitExecutable(path.join(os.tmpdir(), "git.cmd"))).toThrow(
        expect.objectContaining({ code: "E_GIT_NOT_FOUND" }),
      );
      expect(() => resolveGitExecutable(path.join(os.tmpdir(), "git.bat"))).toThrow(
        expect.objectContaining({ code: "E_GIT_NOT_FOUND" }),
      );
    }
  });

  it("resolves a canonical absolute path from PATH", () => {
    const resolved = resolveGitExecutable();
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(realpathSync(resolved));
  });
});

describe("new exact-shape builders", () => {
  it("builds the exact ADR-030 shapes", () => {
    expect(versionBuildOptionsArgs()).toEqual(["version", "--build-options"]);
    expect(catFileBatchCheckArgs()).toEqual(["cat-file", "--batch-check"]);
    expect(diffPairsArgs()).toEqual([
      "-c",
      "core.quotePath=true",
      "diff-pairs",
      "-z",
      "--unified=0",
      "--diff-algorithm=myers",
      "--inter-hunk-context=0",
      "--no-indent-heuristic",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
    ]);
  });
});
