import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  GitRunner,
  preflightBlobSizes,
  resolveGitExecutable,
  type SpawnImpl,
} from "@changeimpact/git-intel";

/**
 * ADR-030 §11 preflight coverage: the fake `cat-file --batch-check` transport
 * records the streamed query bytes and replies with scripted response lines,
 * so framing, dedup, ordering, BigInt grammar and error mapping are all
 * observable at the runner seam.
 */

const BUILD_OPTIONS = `git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`;
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

type Mode = "respond" | "earlyClose" | "silent";

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly received: Buffer[] = [];
  private closeEmitted = false;

  constructor(
    mode: Mode,
    private readonly response: string,
    private readonly exitCode: number,
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.received.push(chunk));
    this.stdin.on("finish", () => {
      if (mode !== "respond") return;
      setImmediate(() => {
        if (this.response !== "") this.stdout.write(this.response);
        this.stdout.end();
        this.stderr.end();
        this.emitClose(exitCode);
      });
    });
    this.stdin.on("close", () => {
      if (mode === "respond") setImmediate(() => this.emitClose(exitCode));
    });
    if (mode === "earlyClose") {
      setImmediate(() => this.emitClose(0));
    }
  }

  private emitClose(code: number): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code, null);
  }

  kill(): boolean {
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
  mode: Mode,
  response: string,
  exitCode = 0,
  gitConfig: { commandTimeoutMs?: number; maxOutputBytes?: number } = {},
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
    const child = new FakeChild(mode, response, exitCode);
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

const blobLine = (oid: string, size: string): string => `${oid} blob ${size}\n`;

describe("preflightBlobSizes", () => {
  it("streams exact 41-byte queries, deduplicates by first appearance, preserves order", async () => {
    const { runner, children } = makeRunner(
      "respond",
      blobLine(B, "0") + blobLine(A, "18446744073709551615"),
    );
    const sizes = await preflightBlobSizes(runner, [B, A, B], { maxChangedFiles: 5000 });
    expect([...sizes.entries()]).toEqual([
      [B, 0n],
      [A, 18446744073709551615n],
    ]);
    const sent = Buffer.concat(children[0]?.received ?? []);
    expect(sent.toString("ascii")).toBe(`${B}\n${A}\n`);
    expect(sent.length).toBe(82);
  });

  it("normalizes OID case before dedup and response matching", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "7"));
    const sizes = await preflightBlobSizes(runner, [A.toUpperCase()], { maxChangedFiles: 10 });
    expect(sizes.get(A)).toBe(7n);
  });

  it("returns an empty map without spawning for no present objects", async () => {
    const { runner, children } = makeRunner("respond", "");
    expect(await preflightBlobSizes(runner, [], { maxChangedFiles: 10 })).toEqual(new Map());
    expect(children).toHaveLength(0);
  });

  it("rejects malformed OIDs before any Git execution", async () => {
    const { runner, children } = makeRunner("respond", "");
    await expect(preflightBlobSizes(runner, ["xyz"], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_USAGE",
    });
    expect(children).toHaveLength(0);
  });

  it("enforces the 2 x maxChangedFiles distinct bound before spawning", async () => {
    const { runner, children } = makeRunner("respond", "");
    await expect(
      preflightBlobSizes(runner, [A, B, C], { maxChangedFiles: 1 }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
    expect(children).toHaveLength(0);
  });

  it("maps a missing object to E_GIT_UNSUPPORTED with the OID", async () => {
    const { runner } = makeRunner("respond", `${A} missing\n`);
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
      details: { oid: A },
    });
  });

  it("maps a non-blob object to E_GIT_UNSUPPORTED", async () => {
    const { runner } = makeRunner("respond", `${A} tree 123\n`);
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it.each([
    ["leading zeros", "007"],
    ["negative", "-1"],
    ["non-numeric", "abc"],
    ["above uint64 max", "18446744073709551616"],
    ["twenty digits above max", "99999999999999999999"],
  ])("rejects malformed size (%s) with E_GIT", async (_name, size) => {
    const { runner } = makeRunner("respond", blobLine(A, size));
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("rejects truncated output (fewer lines than queries)", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "1"));
    await expect(preflightBlobSizes(runner, [A, B], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("rejects extra response lines", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "1") + blobLine(B, "2"));
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("rejects identity mismatch / out-of-order responses", async () => {
    const { runner } = makeRunner("respond", blobLine(B, "1") + blobLine(A, "2"));
    await expect(preflightBlobSizes(runner, [A, B], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("rejects duplicate responses for one query (second query unmatched)", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "1") + blobLine(A, "1"));
    await expect(preflightBlobSizes(runner, [A, B], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("rejects malformed response headers", async () => {
    const { runner } = makeRunner("respond", "garbage line here\n");
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("enforces the effective output cap min(16 MiB, maxOutputBytes)", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "1"), 0, { maxOutputBytes: 32 });
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
  });

  it("propagates a nonzero Git exit as E_GIT", async () => {
    const { runner } = makeRunner("respond", blobLine(A, "1"), 128);
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("fails closed with E_GIT when Git exits before answering the queries", async () => {
    const { runner } = makeRunner("earlyClose", "");
    await expect(
      preflightBlobSizes(runner, [A, B], { maxChangedFiles: 10 }),
    ).rejects.toMatchObject({ code: "E_GIT" });
  });

  it("times out boundedly when Git never responds", async () => {
    const { runner } = makeRunner("silent", "", 0, { commandTimeoutMs: 200 });
    const started = Date.now();
    await expect(preflightBlobSizes(runner, [A], { maxChangedFiles: 10 })).rejects.toMatchObject({
      code: "E_GIT_TIMEOUT",
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);
});
