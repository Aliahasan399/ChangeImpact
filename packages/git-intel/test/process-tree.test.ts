import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitRunner,
  resolveGitExecutable,
  type SpawnImpl,
} from "@changeimpact/git-intel";

/**
 * These tests launch a real parent process that launches a real grandchild, then
 * force the Git runner to cancel. They use only `node` scripts and native
 * handles, so the same test runs on Windows and POSIX CI.
 */

class FakeVersionProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor() {
    super();
    setImmediate(() => {
      this.stdout.write(`git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`);
      this.stdout.end();
      this.stderr.end();
      this.emit("close", 0, null);
    });
  }

  kill(): boolean {
    return true;
  }
}

const dirs: string[] = [];
const pids: number[] = [];

afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
});

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await sleep(25);
  }
  return predicate();
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface TreeFixture {
  root: string;
  parentScript: string;
  grandchildScript: string;
  startedFile: string;
  survivedFile: string;
  childPidFile: string;
}

async function createTreeFixture(): Promise<TreeFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "changeimpact-tree-"));
  dirs.push(root);
  const parentScript = path.join(root, "parent.mjs");
  const grandchildScript = path.join(root, "grandchild.mjs");
  const startedFile = path.join(root, "grandchild-started");
  const survivedFile = path.join(root, "grandchild-survived");
  const childPidFile = path.join(root, "grandchild.pid");

  await writeFile(
    grandchildScript,
    [
      'import { writeFileSync } from "node:fs";',
      "const [, , started, survived, survivedDelayMs] = process.argv;",
      'writeFileSync(started, "started");',
      "setTimeout(() => {",
      '  writeFileSync(survived, "survived");',
      "}, Number(survivedDelayMs ?? 1500));",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );

  await writeFile(
    parentScript,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      "const [, , grandchild, started, survived, pidFile, mode] = process.argv;",
      'const survivedDelay = mode === "flood" ? "1500" : "11000";',
      'const child = spawn(process.execPath, [grandchild, started, survived, survivedDelay], { stdio: "ignore" });',
      "writeFileSync(pidFile, String(child.pid));",
      'if (mode === "flood") {',
      '  const chunk = "x".repeat(65536);',
      "  const pump = () => {",
      "    if (!process.stdout.destroyed) {",
      "      process.stdout.write(chunk);",
      "      setImmediate(pump);",
      "    }",
      "  };",
      "  const floodDeadline = Date.now() + 10000;",
      "  const waitForGrandchild = () => {",
      "    if (existsSync(started)) {",
      "      pump();",
      "    } else if (Date.now() < floodDeadline) {",
      "      setTimeout(waitForGrandchild, 10);",
      "    }",
      "  };",
      "  waitForGrandchild();",
      "}",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );

  return { root, parentScript, grandchildScript, startedFile, survivedFile, childPidFile };
}

function makeRunner(
  fixture: TreeFixture,
  mode: "hang" | "flood",
  config: { commandTimeoutMs?: number } = {},
): { runner: GitRunner; parentPid: () => number | undefined } {
  let parentPid: number | undefined;
  const spawnImpl: SpawnImpl = (_command, args, options) => {
    if (args[0] === "version" && (args.length === 1 || args[1] === "--build-options")) {
      return new FakeVersionProcess() as unknown as ReturnType<SpawnImpl>;
    }
    const child = spawn(
      process.execPath,
      [
        fixture.parentScript,
        fixture.grandchildScript,
        fixture.startedFile,
        fixture.survivedFile,
        fixture.childPidFile,
        mode,
      ],
      {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        // The production runner sets this on POSIX; the test seam must preserve it.
        detached: options.detached === true,
      },
    );
    parentPid = child.pid ?? undefined;
    if (parentPid !== undefined) {
      pids.push(parentPid);
    }
    return child;
  };
  return {
    runner: new GitRunner(fixture.root, {
      spawnImpl,
      gitExecutable: resolveGitExecutable(),
      gitConfig: config,
    }),
    parentPid: () => parentPid,
  };
}

describe("process-tree termination", () => {
  it("kills the whole tree on timeout, including a started grandchild", async () => {
    const fixture = await createTreeFixture();
    const { runner, parentPid } = makeRunner(fixture, "hang", { commandTimeoutMs: 10000 });

    const run = runner.run(["rev-parse", "--show-object-format"]);
    const started = await waitFor(() => existsSync(fixture.startedFile), 5000);
    expect(started, "grandchild must actually start").toBe(true);

    await expect(run).rejects.toMatchObject({ code: "E_GIT_TIMEOUT" });

    const grandchildPid = Number(readFileSync(fixture.childPidFile, "utf8"));
    if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
      pids.push(grandchildPid);
    }

    // Wait past the grandchild's delayed marker (11000 ms after its start) before asserting.
    await sleep(4000);
    expect(existsSync(fixture.survivedFile), "grandchild must not act after cancellation").toBe(false);
    const parentDead = await waitFor(() => !isAlive(parentPid() as number), 5000);
    expect(parentDead, "parent must be dead").toBe(true);
    const grandchildDead = await waitFor(() => !isAlive(grandchildPid), 5000);
    expect(grandchildDead, "grandchild must be dead").toBe(true);
  }, 20_000);

  it("kills the whole tree on output-limit cancellation", async () => {
    const fixture = await createTreeFixture();
    const { runner, parentPid } = makeRunner(fixture, "flood", { commandTimeoutMs: 8000 });

    const run = runner.run(["rev-parse", "--show-object-format"], 1024);
    // Attach rejection handling immediately, before waiting for the startup
    // marker: the marker-gated flood can trip the output limit before the
    // waitFor poll observes the marker, and an unobserved early rejection
    // would surface as an unhandled rejection.
    const runOutcome = run.then(
      (value) => ({ kind: "fulfilled" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const started = await waitFor(() => existsSync(fixture.startedFile), 5000);
    expect(started, "grandchild must actually start").toBe(true);

    const outcome = await runOutcome;
    if (outcome.kind !== "rejected") {
      throw new Error("runner unexpectedly fulfilled instead of rejecting on output limit");
    }
    expect(outcome.error).toMatchObject({ code: "E_LIMIT_EXCEEDED" });

    const grandchildPid = Number(readFileSync(fixture.childPidFile, "utf8"));
    if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
      pids.push(grandchildPid);
    }

    await sleep(2000);
    expect(existsSync(fixture.survivedFile), "grandchild must not act after cancellation").toBe(false);
    expect(isAlive(parentPid() as number), "parent must be dead").toBe(false);
    expect(isAlive(grandchildPid), "grandchild must be dead").toBe(false);
  }, 20_000);
});