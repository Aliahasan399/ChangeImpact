import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  catFileBatchCheckArgs,
  diffPairsArgs,
  GitRunner,
  resolveGitExecutable,
  type SpawnImpl,
} from "@changeimpact/git-intel";

/**
 * ADR-030 §7 streaming coverage. The fake child records every stdin write
 * size so chunk bounding, backpressure and exact accounting are observable
 * rather than assumed. The executable probe is answered with compliant
 * build-options output, exactly as a real Git install must.
 */

const BUILD_OPTIONS = `git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`;

type FakeMode =
  | "echo"
  | "nonzero"
  | "earlyExit"
  | "floodOnData"
  | "floodNow"
  | "silent"
  | "backpressure";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: PassThrough & { writeSizes: number[] };
  readonly received: Buffer[] = [];
  killed = false;
  private closeEmitted = false;

  private emitClose(code: number): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code, null);
  }

  constructor(private readonly mode: FakeMode) {
    super();
    const stdin = new PassThrough({
      highWaterMark: mode === "backpressure" ? 1 : 65536,
    }) as PassThrough & { writeSizes: number[] };
    stdin.writeSizes = [];
    const originalWrite = stdin.write.bind(stdin) as (
      ...args: unknown[]
    ) => boolean;
    (stdin as unknown as { write: (...args: unknown[]) => boolean }).write = (
      ...args: unknown[]
    ) => {
      const chunk = args[0] as Buffer;
      stdin.writeSizes.push(chunk.length);
      return originalWrite(...args);
    };
    this.stdin = stdin;
    if (mode !== "backpressure") {
      stdin.on("data", (chunk: Buffer) => this.received.push(chunk));
    }
    if (mode === "floodOnData") {
      stdin.on("data", () => {
        this.stdout.write(Buffer.alloc(8192, 0x62));
      });
    }
    if (mode === "echo" || mode === "nonzero" || mode === "backpressure") {
      stdin.on("finish", () => {
        setImmediate(() => {
          this.stdout.write("done");
          this.stdout.end();
          this.stderr.end();
          this.emitClose(mode === "nonzero" ? 3 : 0);
        });
      });
      // A real child exits when its stdin is destroyed; mirror that so
      // writer-failure tests settle through the runner instead of timing out.
      stdin.on("close", () => {
        setImmediate(() => this.emitClose(0));
      });
    }
    if (mode === "earlyExit") {
      setImmediate(() => this.emit("close", 0, null));
    }
    if (mode === "floodNow") {
      setImmediate(() => this.stdout.write(Buffer.alloc(8192, 0x62)));
    }
  }

  startReading(): void {
    this.stdin.on("data", (chunk: Buffer) => this.received.push(chunk));
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

class ProbeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill(): boolean {
    return true;
  }
}

function makeRunner(
  mode: FakeMode,
  gitConfig: { commandTimeoutMs?: number } = {},
): { runner: GitRunner; children: FakeChild[] } {
  const children: FakeChild[] = [];
  const spawnImpl: SpawnImpl = (_command, args) => {
    if (args[0] === "version") {
      const probe = new ProbeChild();
      setImmediate(() => {
        probe.stdout.write(BUILD_OPTIONS);
        probe.stdout.end();
        probe.stderr.end();
        probe.emit("close", 0, null);
      });
      return probe as unknown as ChildProcess;
    }
    const child = new FakeChild(mode);
    children.push(child);
    return child as unknown as ChildProcess;
  };
  return {
    runner: new GitRunner(os.tmpdir(), {
      spawnImpl,
      gitExecutable: resolveGitExecutable(),
      gitConfig,
    }),
    children,
  };
}

async function* gen(chunks: Iterable<Uint8Array>): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function trackUnhandled(): { events: unknown[]; stop: () => void } {
  const events: unknown[] = [];
  const onUnhandled = (error: unknown): void => {
    events.push(error);
  };
  process.on("unhandledRejection", onUnhandled);
  return {
    events,
    stop: () => process.off("unhandledRejection", onUnhandled),
  };
}

describe("GitRunner bounded stdin streaming (ADR-030 §7)", () => {
  it("completes with empty input", async () => {
    const { runner, children } = makeRunner("echo");
    const result = await runner.runWithStdin(catFileBatchCheckArgs(), gen([]));
    expect(result.exitCode).toBe(0);
    expect(result.text).toBe("done");
    expect(children[0]?.received).toEqual([]);
    expect(children[0]?.stdin.writeSizes).toEqual([]);
  });

  it("delivers single and multiple chunks byte-exactly", async () => {
    const { runner, children } = makeRunner("echo");
    const chunks = [Buffer.from("hello "), Buffer.from("stream"), Buffer.alloc(0)];
    const result = await runner.runWithStdin(catFileBatchCheckArgs(), gen(chunks));
    expect(result.exitCode).toBe(0);
    expect(Buffer.concat(children[0]?.received ?? []).toString("utf8")).toBe("hello stream");
    expect(children[0]?.stdin.writeSizes).toEqual([6, 6]);
  });

  it("accepts a chunk exactly at the 64 KiB bound", async () => {
    const { runner, children } = makeRunner("echo");
    const chunk = Buffer.alloc(65536, 0x61);
    await runner.runWithStdin(catFileBatchCheckArgs(), gen([chunk]));
    expect(children[0]?.stdin.writeSizes).toEqual([65536]);
    expect(Buffer.concat(children[0]?.received ?? []).equals(chunk)).toBe(true);
  });

  it("slices oversized chunks into bounded subarray writes with exact accounting", async () => {
    const { runner, children } = makeRunner("echo");
    const chunk = Buffer.alloc(200_000, 0x63);
    await runner.runWithStdin(catFileBatchCheckArgs(), gen([chunk]));
    const sizes = children[0]?.stdin.writeSizes ?? [];
    expect(Math.max(...sizes)).toBeLessThanOrEqual(65536);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(200_000);
    expect(Buffer.concat(children[0]?.received ?? []).equals(chunk)).toBe(true);
  });

  it("honors backpressure: the second write waits for drain", async () => {
    const { runner, children } = makeRunner("backpressure");
    const first = Buffer.alloc(1000, 0x61);
    const second = Buffer.alloc(1000, 0x62);
    const observed = trackUnhandled();
    try {
      const run = runner.runWithStdin(catFileBatchCheckArgs(), gen([first, second]));
      expect(await waitForCondition(() => children[0] !== undefined, 5000)).toBe(true);
      const child = children[0] as FakeChild;
      expect(await waitForCondition(() => child.stdin.writeSizes.length >= 1, 5000)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(child.stdin.writeSizes).toHaveLength(1);
      child.startReading();
      const result = await run;
      expect(result.exitCode).toBe(0);
      expect(Buffer.concat(child.received).equals(Buffer.concat([first, second]))).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      observed.stop();
    }
  });

  it("maps a throwing input iterator to E_GIT and destroys stdin", async () => {
    const { runner, children } = makeRunner("echo");
    const observed = trackUnhandled();
    async function* throwing(): AsyncIterable<Uint8Array> {
      yield Buffer.from("x");
      throw new Error("iterator boom");
    }
    try {
      await expect(runner.runWithStdin(catFileBatchCheckArgs(), throwing())).rejects.toMatchObject({
        code: "E_GIT",
      });
      expect(await waitForCondition(() => children[0]?.stdin.destroyed === true, 5000)).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      observed.stop();
    }
  });

  it("rejects non-Uint8Array chunks with E_GIT", async () => {
    const { runner } = makeRunner("echo");
    async function* bad(): AsyncIterable<Uint8Array> {
      yield "not-bytes" as unknown as Uint8Array;
    }
    await expect(runner.runWithStdin(catFileBatchCheckArgs(), bad())).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("maps early child exit before input completion to E_GIT and stops consuming", async () => {
    const { runner } = makeRunner("earlyExit");
    const observed = trackUnhandled();
    let cleaned = false;
    async function* slow(): AsyncIterable<Uint8Array> {
      try {
        yield Buffer.from("first");
        await new Promise((resolve) => setTimeout(resolve, 300));
        yield Buffer.from("second");
      } finally {
        cleaned = true;
      }
    }
    try {
      await expect(runner.runWithStdin(catFileBatchCheckArgs(), slow())).rejects.toMatchObject({
        code: "E_GIT",
      });
      expect(await waitForCondition(() => cleaned, 5000)).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      observed.stop();
    }
  });

  it("reports nonzero exit after complete input as E_GIT", async () => {
    const { runner } = makeRunner("nonzero");
    await expect(
      runner.runWithStdin(catFileBatchCheckArgs(), gen([Buffer.from("x")])),
    ).rejects.toMatchObject({ code: "E_GIT" });
  });

  it("times out while streaming and destroys stdin", async () => {
    const { runner, children } = makeRunner("silent", { commandTimeoutMs: 200 });
    const observed = trackUnhandled();
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    async function* pending(): AsyncIterable<Uint8Array> {
      yield Buffer.from("x");
      await gate;
      yield Buffer.from("y");
    }
    try {
      const started = Date.now();
      await expect(runner.runWithStdin(catFileBatchCheckArgs(), pending())).rejects.toMatchObject({
        code: "E_GIT_TIMEOUT",
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await waitForCondition(() => children[0]?.stdin.destroyed === true, 5000)).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      releaseGate?.();
      observed.stop();
    }
  });

  it("reports output overflow while streaming input", async () => {
    const { runner } = makeRunner("floodOnData");
    await expect(
      runner.runWithStdin(catFileBatchCheckArgs(), gen([Buffer.from("x")]), 1024),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("prefers overflow over timeout while streaming", async () => {
    const { runner } = makeRunner("floodNow", { commandTimeoutMs: 25 });
    await expect(
      runner.runWithStdin(catFileBatchCheckArgs(), gen([Buffer.from("x")]), 1024),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("force-settles while stdin remains active and the child never closes", async () => {
    const { runner, children } = makeRunner("silent", { commandTimeoutMs: 25 });
    const observed = trackUnhandled();
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    async function* pending(): AsyncIterable<Uint8Array> {
      yield Buffer.from("x");
      await gate;
      yield Buffer.from("y");
    }
    try {
      const started = Date.now();
      await expect(runner.runWithStdin(catFileBatchCheckArgs(), pending())).rejects.toMatchObject({
        code: "E_GIT_TIMEOUT",
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(3_000);
      expect(elapsed).toBeLessThan(10_000);
      expect(await waitForCondition(() => children[0]?.stdin.destroyed === true, 5000)).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      releaseGate?.();
      observed.stop();
    }
  }, 15_000);

  it("settles despite a never-resolving iterator return() (F2)", async () => {
    const { runner, children } = makeRunner("silent", { commandTimeoutMs: 25 });
    const observed = trackUnhandled();
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let returnCalled = false;
    const iterable: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        let yielded = false;
        return {
          next(): Promise<IteratorResult<Uint8Array>> {
            if (!yielded) {
              yielded = true;
              return Promise.resolve({ done: false, value: Buffer.from("x") });
            }
            return gate.then(() => ({ done: true as const, value: undefined }));
          },
          return(): Promise<IteratorResult<Uint8Array>> {
            returnCalled = true;
            return new Promise<IteratorResult<Uint8Array>>(() => undefined);
          },
        };
      },
    };
    try {
      const started = Date.now();
      await expect(runner.runWithStdin(catFileBatchCheckArgs(), iterable)).rejects.toMatchObject({
        code: "E_GIT_TIMEOUT",
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(returnCalled).toBe(true);
      expect(await waitForCondition(() => children[0]?.stdin.destroyed === true, 5000)).toBe(true);
      expect(observed.events).toEqual([]);
    } finally {
      releaseGate?.();
      observed.stop();
    }
  }, 15_000);

  it("overflow wins when the iterator fails inside the same cancellation window (F2)", async () => {
    const { runner, children } = makeRunner("floodOnData");
    const observed = trackUnhandled();
    async function* overflowingThenThrowing(): AsyncIterable<Uint8Array> {
      yield Buffer.from("x");
      // Overflow cancellation (which destroys stdin) lands first; the
      // subsequent iterator failure must not replace it.
      await waitForCondition(() => children[0]?.stdin.destroyed === true, 5000);
      throw new Error("iterator boom after overflow");
    }
    try {
      await expect(
        runner.runWithStdin(catFileBatchCheckArgs(), overflowingThenThrowing(), 1024),
      ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
      expect(observed.events).toEqual([]);
    } finally {
      observed.stop();
    }
  });
});

describe("new allowlist shapes through the streaming runner", () => {
  it("accepts the exact diff-pairs shape", async () => {
    const { runner, children } = makeRunner("echo");
    const result = await runner.runWithStdin(diffPairsArgs(), gen([Buffer.from("x")]));
    expect(result.exitCode).toBe(0);
    expect(children).toHaveLength(1);
  });

  it("rejects extra, reordered, and truncated diff-pairs variants with E_USAGE", async () => {
    const { runner } = makeRunner("echo");
    await expect(
      runner.runWithStdin([...diffPairsArgs(), "extra"], gen([])),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    const reordered = diffPairsArgs();
    const tmp = reordered[4] as string;
    reordered[4] = reordered[5] as string;
    reordered[5] = tmp;
    await expect(runner.runWithStdin(reordered, gen([]))).rejects.toMatchObject({
      code: "E_USAGE",
    });
    await expect(
      runner.runWithStdin(["diff-pairs", "-z"], gen([])),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      runner.runWithStdin(["cat-file", "--batch-check", "extra"], gen([])),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    // `--batch` became an exact legitimate shape in M3-4 (batched blob
    // contents); near-miss variants stay rejected.
    await expect(
      runner.runWithStdin(["cat-file", "--batch", "extra"], gen([])),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    const batchResult = await runner.runWithStdin(
      ["cat-file", "--batch"],
      gen([Buffer.from("x\n")]),
    );
    expect(batchResult.exitCode).toBe(0);
  });
});
