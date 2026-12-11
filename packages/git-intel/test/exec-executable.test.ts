import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  assertGitExecutable,
  resolveGitExecutable,
  type SpawnImpl,
} from "@changeimpact/git-intel";

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  constructor(
    private readonly mode: "silent" | "overflow-no-close" | "overflow-then-close" | "stderr-only-version" = "silent",
  ) {
    super();
  }

  kill(): boolean {
    if (this.mode === "overflow-then-close") {
      setImmediate(() => this.emit("close", null, "SIGKILL"));
    }
    return true;
  }
}

function fakeSpawn(mode: FakeProcess["mode"]): { spawnImpl: SpawnImpl } {
  const spawnImpl: SpawnImpl = () => {
    const child = new FakeProcess(mode);
    setImmediate(() => {
      if (mode === "silent") {
        // Never emit data or close; the verification timer must force settlement.
        return;
      }
      if (mode === "overflow-no-close" || mode === "overflow-then-close") {
        child.stdout.write(Buffer.alloc(4_100, 0x61));
        child.stderr.write(Buffer.alloc(100, 0x62));
        if (mode === "overflow-then-close") {
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        }
        return;
      }
      if (mode === "stderr-only-version") {
        child.stderr.write("git version 2.53.0\n");
        child.stderr.end();
        child.stdout.end();
        child.emit("close", 0, null);
      }
    });
    return child as unknown as ChildProcess;
  };
  return { spawnImpl };
}

describe("assertGitExecutable", () => {
  it("accepts the real Git executable on this host", async () => {
    const info = await assertGitExecutable(resolveGitExecutable());
    expect(info.major).toBe(2);
    expect(info.sizeofSizeT).toBe(8);
    expect(info.sizeofLong === 4 || info.sizeofLong === 8).toBe(true);
  });

  it("rejects a child that never closes with E_GIT_TIMEOUT", async () => {
    const { spawnImpl } = fakeSpawn("silent");
    await expect(assertGitExecutable("git", spawnImpl, 20)).rejects.toMatchObject({
      code: "E_GIT_TIMEOUT",
    });
  }, 10_000);

  it("rejects a Git-looking version string written only to stderr", async () => {
    const { spawnImpl } = fakeSpawn("stderr-only-version");
    await expect(assertGitExecutable("git", spawnImpl, 1_000)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("rejects output exceeding 4096 combined bytes", async () => {
    const { spawnImpl } = fakeSpawn("overflow-then-close");
    await expect(assertGitExecutable("git", spawnImpl, 1_000)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
  });

  it("still settles with E_LIMIT_EXCEEDED when the overflowing child never closes", async () => {
    const { spawnImpl } = fakeSpawn("overflow-no-close");
    await expect(assertGitExecutable("git", spawnImpl, 20)).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
  }, 10_000);
});
