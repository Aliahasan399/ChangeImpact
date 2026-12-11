import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { GitRunner, type SpawnImpl } from "@changeimpact/git-intel";

/** Compliant `--build-options` probe output for the host platform (ADR-030 §6). */
const FAKE_BUILD_OPTIONS = `git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`;

/**
 * Gate A regression coverage: after cancellation (timeout or output overflow),
 * the runner must settle its promise within a bounded grace period even if the
 * child never emits `close` (an escaped descendant may hold stdout/stderr open).
 *
 * The fake child deliberately never emits `close` unless a test asks it to, and
 * leaves `pid` undefined so termination takes the no-OS-process path on every
 * platform (no real signals, no taskkill).
 */
class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killRequested = false;

  constructor(
    private readonly mode: "silent" | "overflow" | "overflow-then-close",
  ) {
    super();
  }

  // No pid on purpose: terminateProcessTree takes the child.kill() fallback.
  kill(): boolean {
    this.killRequested = true;
    return true;
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

interface FakeSpawnResult {
  spawnImpl: SpawnImpl;
  childRef: () => FakeProcess | undefined;
}

function fakeSpawn(mode: FakeProcess["mode"]): FakeSpawnResult {
  let child: FakeProcess | undefined;
  const spawnImpl: SpawnImpl = (_command, args) => {
    if (args[0] === "version" && (args.length === 1 || args[1] === "--build-options")) {
      // executable verification probe: answer immediately and close cleanly.
      const probe = new FakeProcess("silent");
      setImmediate(() => {
        probe.stdout.write(FAKE_BUILD_OPTIONS);
        probe.stdout.end();
        probe.stderr.end();
        probe.emit("close", 0, null);
      });
      return probe as unknown as ChildProcess;
    }
    child = new FakeProcess(mode);
    setImmediate(() => {
      if (mode === "overflow" || mode === "overflow-then-close") {
        child.stdout.write(Buffer.alloc(4_096, 0x61));
        child.stdout.write(Buffer.alloc(4_096, 0x62));
        if (mode === "overflow-then-close") {
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        }
      }
      // "silent": never emit anything; the timer and force-settlement drive the outcome.
    });
    return child as unknown as ChildProcess;
  };
  return { spawnImpl, childRef: () => child };
}

function makeRunner(
  spawnImpl: SpawnImpl,
  gitConfig: { commandTimeoutMs?: number; maxOutputBytes?: number },
): GitRunner {
  return new GitRunner(os.tmpdir(), { spawnImpl, gitConfig });
}

describe("GitRunner bounded settlement after cancellation", () => {
  it("reports E_GIT_TIMEOUT when the timeout fires and close follows normally", async () => {
    const { spawnImpl, childRef } = fakeSpawn("silent");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 25 });
    const promise = runner.run(["rev-parse", "--show-object-format"]);
    const outcomePromise = promise.then(
      (value) => ({ kind: "fulfilled" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const registered = await waitForCondition(() => childRef() !== undefined, 5000);
    expect(registered, "fake child must be registered").toBe(true);
    const cancelled = await waitForCondition(() => childRef()?.killRequested === true, 5000);
    expect(cancelled, "timeout cancellation must be requested").toBe(true);
    childRef()!.emit("close", 0, null);
    const outcome = await outcomePromise;
    if (outcome.kind !== "rejected") {
      throw new Error("runner unexpectedly fulfilled instead of rejecting on timeout");
    }
    expect(outcome.error).toMatchObject({ code: "E_GIT_TIMEOUT" });
  });

  it("reports E_LIMIT_EXCEEDED when output overflows and close follows normally", async () => {
    const { spawnImpl } = fakeSpawn("overflow-then-close");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 5_000, maxOutputBytes: 16 });
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("settles with E_GIT_TIMEOUT when the child never emits close after a timeout", async () => {
    const { spawnImpl } = fakeSpawn("silent");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 25 });
    const started = Date.now();
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_GIT_TIMEOUT" });
    const elapsed = Date.now() - started;
    // Force settlement fires after TERMINATION_GRACE_MS + TASKKILL_TIMEOUT_MS + 250.
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
    expect(elapsed).toBeLessThan(10_000);
  }, 10_000);

  it("settles with E_LIMIT_EXCEEDED when the child never emits close after overflow", async () => {
    const { spawnImpl } = fakeSpawn("overflow");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 30_000, maxOutputBytes: 16 });
    const started = Date.now();
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
    expect(elapsed).toBeLessThan(10_000);
  }, 10_000);

  it("ignores a late close after force settlement", async () => {
    const { spawnImpl, childRef } = fakeSpawn("silent");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 25 });
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_GIT_TIMEOUT" });
    // Late events must not throw, reject again, or crash the process.
    childRef()!.emit("close", 0, null);
    await new Promise((resolve) => setImmediate(resolve));
  }, 10_000);

  it("ignores a late error after force settlement", async () => {
    const { spawnImpl, childRef } = fakeSpawn("silent");
    const unhandled: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on("uncaughtException", onUncaught);
    try {
      const runner = makeRunner(spawnImpl, { commandTimeoutMs: 25 });
      await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_GIT_TIMEOUT" });
      childRef()!.emit("error", new Error("late spawn failure"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
  }, 10_000);

  it("keeps normal successful close behavior unchanged", async () => {
    const spawnImpl: SpawnImpl = (_command, args) => {
      const child = new FakeProcess("silent");
      setImmediate(() => {
        child.stdout.write(args[0] === "version" ? FAKE_BUILD_OPTIONS : "payload\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    };
    const runner = makeRunner(spawnImpl, {});
    const result = await runner.run(["rev-parse", "--show-object-format"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString("utf8")).toBe("payload\n");
  });

  it("keeps spawn-failure behavior unchanged (E_GIT_NOT_FOUND)", async () => {
    const spawnImpl: SpawnImpl = (_command, args) => {
      if (args[0] === "version" && (args.length === 1 || args[1] === "--build-options")) {
        const probe = new FakeProcess("silent");
        setImmediate(() => {
          probe.stdout.write(FAKE_BUILD_OPTIONS);
          probe.stdout.end();
          probe.stderr.end();
          probe.emit("close", 0, null);
        });
        return probe as unknown as ChildProcess;
      }
      const error = new Error("spawn git ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    };
    const runner = makeRunner(spawnImpl, {});
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_GIT_NOT_FOUND" });
  });

  it("prefers E_LIMIT_EXCEEDED over E_GIT_TIMEOUT when both are observed", async () => {
    // Overflow happens immediately; the timeout fires afterwards but the
    // force-settled outcome must still report the overflow.
    const { spawnImpl } = fakeSpawn("overflow");
    const runner = makeRunner(spawnImpl, { commandTimeoutMs: 25, maxOutputBytes: 16 });
    await expect(runner.run(["rev-parse", "--show-object-format"])).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  }, 10_000);
});
