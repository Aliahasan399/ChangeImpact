import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertGitExecutable,
  buildGlobalArgs,
  catFileBlobArgs,
  GitRunner,
  logHistoryArgs,
  lsTreeArgs,
  resolveGitExecutable,
  revParseCommitArgs,
  revParseParentArgs,
  sanitizeGitEnv,
  statusArgs,
  UNSET_ENV_KEYS,
  validateOid,
  validateRef,
  validatePathspec,
  versionArgs,
  type SpawnImpl,
} from "@changeimpact/git-intel";

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

interface FakeSpec {
  stdout?: Buffer[];
  stderr?: Buffer[];
  code?: number;
  hang?: boolean;
  finishOnKill?: boolean;
  spawnError?: Error;
  /** Output reported by the executable-verification probe. */
  gitVersionOutput?: string;
}

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor(readonly finishOnKill: boolean) {
    super();
  }

  kill(): boolean {
    this.killed = true;
    if (this.finishOnKill) {
      setImmediate(() => this.emit("close", null, "SIGKILL"));
    }
    return true;
  }
}

/** Compliant `--build-options` probe output for the host platform (ADR-030 §6). */
const FAKE_BUILD_OPTIONS = `git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8`;

/**
 * Every spawned process first goes through `assertGitExecutable`, which runs
 * `["version", "--build-options"]`. A test double therefore has to answer the
 * build-options probe, exactly as a real compliant Git install must, before
 * the injected behaviour for the command under test applies.
 */
function fakeSpawn(spec: FakeSpec = {}): {
  spawnImpl: SpawnImpl;
  calls: SpawnCall[];
  processes: FakeProcess[];
} {
  const calls: SpawnCall[] = [];
  const processes: FakeProcess[] = [];
  const spawnImpl: SpawnImpl = (command, args, options) => {
    const isExecutableProbe =
      args[0] === "version" && (args.length === 1 || args[1] === "--build-options") && !args.includes("--no-pager");
    calls.push({ command, args: [...args], options });
    const process = new FakeProcess(spec.finishOnKill ?? true);
    processes.push(process);
    setImmediate(() => {
      if (spec.spawnError !== undefined) {
        process.emit("error", spec.spawnError);
        return;
      }
      if (isExecutableProbe) {
        process.stdout.write(`${spec.gitVersionOutput ?? FAKE_BUILD_OPTIONS}\n`);
        process.stdout.end();
        process.stderr.end();
        process.emit("close", 0, null);
        return;
      }
      for (const chunk of spec.stdout ?? []) {
        process.stdout.write(chunk);
      }
      for (const chunk of spec.stderr ?? []) {
        process.stderr.write(chunk);
      }
      process.stdout.end();
      process.stderr.end();
      if (spec.hang !== true) {
        process.emit("close", spec.code ?? 0, null);
      }
    });
    return process as unknown as ChildProcess;
  };
  return { spawnImpl, calls, processes };
}

const root = os.tmpdir();

/** Real spawn, used only so executable verification can succeed. */
function defaultSpawnShim(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(command, [...args], options);
}

function runner(spawnImpl: SpawnImpl, config: Record<string, unknown> = {}): GitRunner {
  return new GitRunner(root, {
    gitExecutable: resolveGitExecutable(),
    spawnImpl,
    gitConfig: config as never,
  });
}

describe("hardened Git runner", () => {
  it("establishes that an executable really is Git, not by filename", async () => {
    const realGit = resolveGitExecutable();
    // The genuine Git installation on this host must verify and report ABI facts.
    const info = await assertGitExecutable(realGit);
    expect(info.major).toBe(2);
    expect(info.sizeofSizeT).toBe(8);
    expect([4, 8]).toContain(info.sizeofLong);

    // A real, executable, non-Git program must be rejected even though it has
    // an absolute path and passes the executable-bit check.
    await expect(assertGitExecutable(process.execPath)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    // A spawn double reporting a non-Git version is rejected.
    const notGit: SpawnImpl = () => {
      const process = new FakeProcess(true);
      setImmediate(() => {
        process.stdout.write("node.js v26.5.0\n");
        process.stdout.end();
        process.stderr.end();
        process.emit("close", 0, null);
      });
      return process as unknown as ChildProcess;
    };
    await expect(assertGitExecutable("C:\\git.exe", notGit)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    // A spawn double reporting an error exit is rejected.
    const failing: SpawnImpl = () => {
      const process = new FakeProcess(true);
      setImmediate(() => process.emit("close", 1, null));
      return process as unknown as ChildProcess;
    };
    await expect(assertGitExecutable("C:\\git.exe", failing)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("resolves an absolute, executable, non-Git path only until verification", async () => {
    // resolveGitExecutable is shape-only: absolute, executable, not a batch
    // wrapper. The behavioural check happens in assertGitExecutable.
    const absolute = process.execPath;
    if (process.platform === "win32") {
      expect(resolveGitExecutable(absolute)).toBe(absolute);
    }

    expect(() => resolveGitExecutable("git")).toThrow(
      expect.objectContaining({ code: "E_GIT_NOT_FOUND" }),
    );
    expect(() =>
      resolveGitExecutable("C:\\does\\not\\exist\\git.exe"),
    ).toThrow(expect.objectContaining({ code: "E_GIT_NOT_FOUND" }));
    // Batch wrappers are refused regardless of existence.
    expect(() =>
      resolveGitExecutable("C:\\Windows\\System32\\cmd.cmd"),
    ).toThrow(expect.objectContaining({ code: "E_GIT_NOT_FOUND" }));
    expect(() =>
      resolveGitExecutable("C:\\Windows\\System32\\git.bat"),
    ).toThrow(expect.objectContaining({ code: "E_GIT_NOT_FOUND" }));
  });

  it("builds the exact global argv in the approved order", () => {
    expect(buildGlobalArgs()).toEqual([
      "-c",
      "core.hooksPath=",
      "-c",
      "core.pager=",
      "-c",
      "pager.diff=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "diff.external=",
      "-c",
      "log.showSignature=false",
      "--no-pager",
      "--no-optional-locks",
    ]);
  });

  it("builds the exact bounded history argv and validates its bound", () => {
    const oid = "a".repeat(40);
    expect(logHistoryArgs(25, oid)).toEqual([
      "log",
      "--format=%x1e%H",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      "--root",
      "--no-show-signature",
      "--topo-order",
      "-n",
      "25",
      oid,
      "--",
    ]);
    expect(revParseParentArgs(oid)).toEqual([
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${oid}^`,
    ]);
    expect(() => logHistoryArgs(0, oid)).toThrow(expect.objectContaining({ code: "E_USAGE" }));
    expect(() => logHistoryArgs(1001, oid)).toThrow(expect.objectContaining({ code: "E_USAGE" }));
  });

  it("sanitizes the environment and drops repository-controlled GIT_* values", () => {
    process.env.GIT_EXTERNAL_DIFF = "evil-diff";
    process.env.GIT_TRACE_SETUP = "1";
    try {
      const env = sanitizeGitEnv("/sandbox");
      for (const key of UNSET_ENV_KEYS) {
        expect(env[key]).toBeUndefined();
      }
      expect(Object.keys(env).some((key) => key.startsWith("GIT_TRACE"))).toBe(false);
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(env.GIT_PAGER).toBe("cat");
      expect(env.HOME).toBe("/sandbox");
      expect(env.XDG_CONFIG_HOME).toBe("/sandbox");
      expect(env.USERPROFILE).toBe("/sandbox");
    } finally {
      delete process.env.GIT_EXTERNAL_DIFF;
      delete process.env.GIT_TRACE_SETUP;
    }
  });

  it("builds subcommand-specific argv without leaking flags", () => {
    expect(revParseCommitArgs("HEAD")).toEqual([
      "rev-parse",
      "--verify",
      "--end-of-options",
      "HEAD^{commit}",
    ]);
    expect(lsTreeArgs("a".repeat(40))).toEqual([
      "ls-tree",
      "-r",
      "-z",
      "--long",
      "a".repeat(40),
    ]);
    expect(catFileBlobArgs("b".repeat(40))).toEqual([
      "cat-file",
      "blob",
      "b".repeat(40),
    ]);
    expect(statusArgs(false)).toEqual([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=no",
    ]);
    expect(statusArgs(true)).toEqual([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    expect(versionArgs()).toEqual(["version"]);
  });

  it("rejects hostile refs, OIDs and pathspecs before argv construction", () => {
    for (const ref of [
      "--upload-pack=evil",
      " HEAD",
      "HEAD\nworld",
      "HEAD..other",
      "HEAD@{1}",
      "HEAD:file",
      "HEAD\\file",
      "HEAD*",
      "refs/heads/x?y",
      "",
    ]) {
      expect(() => validateRef(ref)).toThrow();
    }
    expect(validateRef("HEAD")).toBe("HEAD");
    expect(validateRef("refs/heads/feature/x")).toBe("refs/heads/feature/x");
    expect(() => validateOid("xyz")).toThrow();
    expect(validateOid("A".repeat(40))).toBe("a".repeat(40));
    expect(() => validatePathspec("../escape", 4096)).toThrow();
    expect(() => validatePathspec("/absolute", 4096)).toThrow();
    expect(validatePathspec("-leading-dash", 4096)).toBe("-leading-dash");
  });

  it("rejects pathspec traversal, UNC and Windows device prefixes", () => {
    const escape = expect.objectContaining({ code: "E_PATH_ESCAPE" });
    expect(() => validatePathspec("\\\\server\\share\\file.ts", 4096)).toThrow(escape);
    expect(() => validatePathspec("//server/share/file.ts", 4096)).toThrow(escape);
    expect(() => validatePathspec("\\\\.\\device", 4096)).toThrow(escape);
    expect(() => validatePathspec("C:/x.ts", 4096)).toThrow(escape);
    expect(() => validatePathspec("C:\\x.ts", 4096)).toThrow(escape);
    expect(() => validatePathspec("nested/../../escape", 4096)).toThrow(escape);
    expect(() => validatePathspec("a\0b", 4096)).toThrow(escape);

    if (process.platform === "win32") {
      expect(() => validatePathspec("CON.ts", 4096)).toThrow(escape);
      expect(() => validatePathspec("LPT1/output", 4096)).toThrow(escape);
    }
    // Ordinary relative paths, including backslash names on POSIX.
    expect(validatePathspec("src/a.ts", 4096)).toBe("src/a.ts");
    expect(validatePathspec("dir\\sub\\file.ts", 4096)).toBe("dir\\sub\\file.ts");
    expect(validatePathspec("-leading-dash.ts", 4096)).toBe("-leading-dash.ts");
  });

  it("spawns without a shell and passes global-then-subcommand argv", async () => {
    const { spawnImpl, calls } = fakeSpawn({ stdout: [Buffer.from("sha1\n")] });
    const testRunner = runner(spawnImpl);
    const result = await testRunner.run(["rev-parse", "--show-object-format"]);
    expect(result.text).toBe("sha1\n");

    // Two processes total: the executable-verification probe, then the command.
    expect(calls).toHaveLength(2);
    const probe = calls[0] as SpawnCall;
    const call = calls[1] as SpawnCall;

    expect(probe.command).toBe(testRunner.executable);
    expect(probe.args).toEqual(["version", "--build-options"]);
    expect(probe.options.shell).toBe(false);

    expect(call.command).toBe(testRunner.executable);
    expect(call.args).toEqual([...buildGlobalArgs(), "rev-parse", "--show-object-format"]);
    expect(call.options.shell).toBe(false);
    expect(call.options.windowsHide).toBe(true);
    expect(call.options.cwd).toBe(root);
    expect(sanitizeGitEnv("x").GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  it("fails with E_LIMIT_EXCEEDED when combined output exceeds the cap", async () => {
    const { spawnImpl } = fakeSpawn({
      stdout: [Buffer.alloc(10, 1)],
      stderr: [Buffer.alloc(10, 2)],
      finishOnKill: true,
    });
    await expect(runner(spawnImpl).run(versionArgs(), 15)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
  });

  it("kills the process and fails with E_GIT_TIMEOUT when the deadline passes", async () => {
    const { spawnImpl, processes } = fakeSpawn({ hang: true, finishOnKill: true });
    const timedRunner = new GitRunner(root, {
      spawnImpl,
      gitExecutable: resolveGitExecutable(),
      gitConfig: { commandTimeoutMs: 5 } as never,
    });
    await expect(timedRunner.run(versionArgs())).rejects.toMatchObject({
      code: "E_GIT_TIMEOUT",
    });
    // The first process is the verification probe, which succeeds; the second is
    // the command under test, which is killed on the deadline.
    expect(processes).toHaveLength(2);
    expect((processes[1] as FakeProcess).killed).toBe(true);
  });

  it("maps non-zero exits to E_GIT with sanitized stderr", async () => {
    const { spawnImpl } = fakeSpawn({
      code: 128,
      stderr: [Buffer.from(`fatal: bad ${os.tmpdir()}/secret\n`)],
    });
    await expect(runner(spawnImpl).run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({
      code: "E_GIT",
    });
    try {
      await runner(spawnImpl).run(["rev-parse", "--show-object-format"]);
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(os.tmpdir());
      expect(message).toContain("fatal");
    }
  });

  it("maps spawn failures to E_GIT_NOT_FOUND", async () => {
    const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const { spawnImpl } = fakeSpawn({ spawnError: missing });
    await expect(runner(spawnImpl).run(versionArgs())).rejects.toMatchObject({
      code: "E_GIT_NOT_FOUND",
    });
  });

  it("rejects write subcommands that a hostile caller might request", async () => {
    const { spawnImpl } = fakeSpawn({ stdout: [Buffer.from("ok\n")] });
    const forbidden = runner(spawnImpl);
    const writeCommands = [
      ["reset", "--hard"],
      ["checkout", "HEAD"],
      ["config", "user.name=takeover"],
      ["gc", "--prune=now"],
      ["clean", "-fdx"],
      ["fetch"],
      ["push"],
      ["commit", "-m", "x"],
      ["rebase", "main"],
      ["submodule", "update"],
      ["apply", "patch"],
    ] as const;
    for (const args of writeCommands) {
      await expect(forbidden.run([...args])).rejects.toMatchObject({
        code: "E_USAGE",
      });
    }
  });

  it("enforces the output cap exactly at and one byte above the boundary", async () => {
    // One byte over the cap fails; exactly at the cap succeeds.
    const over = fakeSpawn({ stdout: [Buffer.alloc(11, 1)] });
    await expect(runner(over.spawnImpl).run(versionArgs(), 10)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });

    const atBoundary = fakeSpawn({ stdout: [Buffer.alloc(10, 1)] });
    const result = await runner(atBoundary.spawnImpl).run(versionArgs(), 10);
    expect(result.stdout).toHaveLength(10);
  });

  it("clamps a caller-supplied cap to the configured maximum", async () => {
    const { spawnImpl } = fakeSpawn({ stdout: [Buffer.alloc(64, 1)] });
    const clamped = new GitRunner(root, {
      spawnImpl,
      gitConfig: { maxOutputBytes: 32 } as never,
    });
    await expect(clamped.run(versionArgs(), 1024 * 1024)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
  });

  it("never passes repository-controlled or user-controlled env to the child", async () => {
    const saved = new Map<string, string | undefined>();
    for (const key of [
      "GIT_EXTERNAL_DIFF",
      "GIT_DIR",
      "GIT_TRACE_SETUP",
      "GIT_CONFIG_COUNT",
      "GIT_OBJECT_DIRECTORY",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
    ]) {
      saved.set(key, process.env[key]);
      process.env[key] = "hostile-value";
    }
    try {
      const { spawnImpl, calls } = fakeSpawn({ stdout: [Buffer.from("sha1\n")] });
      await runner(spawnImpl).run(["rev-parse", "--show-object-format"]);
      const commandCall = calls[1] as SpawnCall;
      const commandEnv = commandCall.options.env ?? {};
      for (const key of UNSET_ENV_KEYS) {
        expect(commandEnv[key]).toBeUndefined();
      }
      expect(Object.keys(commandEnv).some((key) => key.startsWith("GIT_TRACE"))).toBe(false);
      expect(commandEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(commandEnv.GIT_TERMINAL_PROMPT).toBe("0");
      expect(commandEnv.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(commandEnv.GIT_PAGER).toBe("cat");
      expect(String(commandEnv.HOME)).not.toContain("hostile");
      expect(commandCall.options.shell).toBe(false);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

describe("temporary sandbox isolation", () => {
  const isProbe = (args: readonly string[]): boolean =>
    args[0] === "version" && (args.length === 1 || args[1] === "--build-options") && !args.includes("--no-pager");

  /**
   * Records the sandbox path handed to the command under test. Assertions check
   * that specific path rather than scanning the shared temp directory, which
   * other test files mutate in parallel.
   */
  function recordingSpawn(spec: FakeSpec = {}): {
    spawnImpl: SpawnImpl;
    sandboxes: string[];
  } {
    const sandboxes: string[] = [];
    const spawnImpl: SpawnImpl = (_command, args, options) => {
      if (!isProbe(args)) {
        sandboxes.push(String(options.env?.HOME));
      }
      const process = new FakeProcess(spec.finishOnKill ?? true);
      setImmediate(() => {
        if (spec.spawnError !== undefined) {
          process.emit("error", spec.spawnError);
          return;
        }
        if (isProbe(args)) {
          process.stdout.write(`${FAKE_BUILD_OPTIONS}\n`);
        } else {
          for (const chunk of spec.stdout ?? []) {
            process.stdout.write(chunk);
          }
          for (const chunk of spec.stderr ?? []) {
            process.stderr.write(chunk);
          }
        }
        process.stdout.end();
        process.stderr.end();
        if (spec.hang !== true) {
          process.emit("close", spec.code ?? 0, null);
        }
      });
      return process as unknown as ChildProcess;
    };
    return { spawnImpl, sandboxes };
  }

  it("removes the sandbox after successful execution", async () => {
    const { spawnImpl, sandboxes } = recordingSpawn();
    await runner(spawnImpl).run(versionArgs());
    expect(sandboxes).toHaveLength(1);
    expect(existsSync(sandboxes[0] as string)).toBe(false);
  });

  it("removes the sandbox after an asynchronous process error", async () => {
    const { spawnImpl, sandboxes } = recordingSpawn({
      spawnError: Object.assign(new Error("async boom"), { code: "EPIPE" }),
    });
    await expect(runner(spawnImpl).run(versionArgs())).rejects.toMatchObject({
      code: "E_GIT",
    });
    expect(existsSync(sandboxes[0] as string)).toBe(false);
  });

  it("removes the sandbox after a timeout failure", async () => {
    const { spawnImpl, sandboxes } = recordingSpawn({ hang: true, finishOnKill: true });
    const timedRunner = new GitRunner(root, {
      spawnImpl,
      gitExecutable: resolveGitExecutable(),
      gitConfig: { commandTimeoutMs: 5 } as never,
    });
    await expect(timedRunner.run(versionArgs())).rejects.toMatchObject({
      code: "E_GIT_TIMEOUT",
    });
    expect(existsSync(sandboxes[0] as string)).toBe(false);
  });

  it("removes the sandbox after an output-limit failure", async () => {
    const { spawnImpl, sandboxes } = recordingSpawn({
      stdout: [Buffer.alloc(64, 1)],
      stderr: [Buffer.alloc(64, 2)],
      finishOnKill: true,
    });
    await expect(runner(spawnImpl).run(versionArgs(), 8)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
    expect(existsSync(sandboxes[0] as string)).toBe(false);
  });

  it("removes the sandbox when process creation throws synchronously", async () => {
    const boom = Object.assign(new Error("sync boom"), { code: "EMFILE" });
    let sandbox = "";
    let verified = false;
    const spawnImpl: SpawnImpl = (_command, args, options) => {
      if (!verified && isProbe(args)) {
        verified = true;
        return defaultSpawnShim(_command, args, options);
      }
      sandbox = String(options.env?.HOME);
      throw boom;
    };

    const failing = new GitRunner(root, { spawnImpl });
    await expect(failing.run(versionArgs())).rejects.toMatchObject({ code: "E_GIT" });
    expect(sandbox).not.toBe("");
    expect(existsSync(sandbox)).toBe(false);
  });

  it("gives concurrent invocations distinct sandbox directories", async () => {
    const { spawnImpl, sandboxes } = recordingSpawn();
    const concurrent = runner(spawnImpl);
    await Promise.all([
      concurrent.run(versionArgs()),
      concurrent.run(versionArgs()),
      concurrent.run(versionArgs()),
    ]);
    const unique = new Set(sandboxes);
    expect(sandboxes).toHaveLength(3);
    expect(unique.size).toBe(3);
    for (const sandbox of sandboxes) {
      expect(existsSync(sandbox)).toBe(false);
    }
  });
});

describe("sandbox cleanup ownership (H-1)", () => {
  const retained: string[] = [];

  afterEach(async () => {
    for (const dir of retained.splice(0)) {
      try {
        await fsp.rm(dir, { recursive: true, force: true });
      } catch {
        // Best effort.
      }
    }
  });

  async function runWithCleanupFailure(
    spec: FakeSpec,
    onCleanup?: (message: string) => void,
  ): Promise<{
    outcome: { ok: true; value: { text: string } } | { ok: false; error: unknown };
    sandbox: string;
    reports: string[];
  }> {
    const { spawnImpl, calls } = fakeSpawn(spec);
    const reports: string[] = [];
    const spy = vi.spyOn(fsp, "rm").mockRejectedValue(
      Object.assign(new Error("resource busy"), { code: "EBUSY" }),
    );
    try {
      const runner = new GitRunner(root, {
        spawnImpl,
        gitExecutable: resolveGitExecutable(),
        onSandboxCleanupError: (message) => {
          reports.push(message);
          onCleanup?.(message);
        },
      });
      const outcome = await runner
        .run(["rev-parse", "--show-object-format"])
        .then((value) => ({ ok: true as const, value }))
        .catch((error: unknown) => ({ ok: false as const, error }));

      const lastCall = calls[calls.length - 1] as SpawnCall;
      const sandbox = String(lastCall.options.env?.HOME);
      // The directory is intentionally retained by the simulated failure.
      expect(existsSync(sandbox)).toBe(true);
      retained.push(sandbox);
      return { outcome, sandbox, reports };
    } finally {
      spy.mockRestore();
    }
  }

  it("preserves a successful result when cleanup fails", async () => {
    const { outcome, reports } = await runWithCleanupFailure({
      stdout: [Buffer.from("sha1\n")],
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.text).toBe("sha1\n");
    }
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("could not be removed");
    expect(reports[0]).not.toContain(os.tmpdir());
  });

  it("preserves the original typed error when cleanup fails", async () => {
    const { outcome, reports } = await runWithCleanupFailure({
      code: 128,
      stderr: [Buffer.from("fatal: simulated\n")],
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect((outcome.error as { code?: string }).code).toBe("E_GIT");
    }
    expect(reports).toHaveLength(1);
  });

  it("invokes the cleanup callback exactly once", async () => {
    let calls = 0;
    const { reports } = await runWithCleanupFailure(
      { stdout: [Buffer.from("sha1\n")] },
      () => {
        calls += 1;
      },
    );
    expect(calls).toBe(1);
    expect(reports).toHaveLength(1);
  });

  it("does not let a throwing cleanup callback mask the result", async () => {
    const { spawnImpl, calls } = fakeSpawn({ stdout: [Buffer.from("sha1\n")] });
    const spy = vi.spyOn(fsp, "rm").mockRejectedValue(
      Object.assign(new Error("resource busy"), { code: "EBUSY" }),
    );
    try {
      const result = await new GitRunner(root, {
        spawnImpl,
        gitExecutable: resolveGitExecutable(),
        onSandboxCleanupError: () => {
          throw new Error("callback boom");
        },
      }).run(["rev-parse", "--show-object-format"]);
      expect(result.text).toBe("sha1\n");
      const lastCall = calls[calls.length - 1] as SpawnCall;
      const sandbox = String(lastCall.options.env?.HOME);
      expect(existsSync(sandbox)).toBe(true);
      retained.push(sandbox);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("executable probe error handling (L1)", () => {
  it("maps synchronous spawn throws to typed errors", async () => {
    const failure = Object.assign(new Error("cannot spawn"), { code: "EMFILE" });
    await expect(
      assertGitExecutable("C:\\git.exe", () => {
        throw failure;
      }),
    ).rejects.toMatchObject({ code: "E_GIT" });

    const missing = Object.assign(new Error("not found"), { code: "ENOENT" });
    await expect(
      assertGitExecutable("C:\\git.exe", () => {
        throw missing;
      }),
    ).rejects.toMatchObject({ code: "E_GIT_NOT_FOUND" });
  });
});
