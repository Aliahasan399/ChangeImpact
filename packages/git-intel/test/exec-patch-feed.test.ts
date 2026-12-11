import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  GitRunner,
  parseRawDiff,
  readPatchFeed,
  resolveGitExecutable,
  type SpawnImpl,
} from "@changeimpact/git-intel";
import type { GitConfigInput } from "@changeimpact/core";

/**
 * ADR-030 T5 bounded patch feed: classification (§9), preflight integration
 * (§§11–12), total-budget enforcement, and bounded diff-pairs execution
 * over retained spans with the caller-level rc0+stderr rule (§28).
 * The fake transport answers `cat-file --batch-check` from a size table and
 * captures the exact bytes fed to `diff-pairs` on stdin.
 */

const BUILD_OPTIONS = `git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`;
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

function recordBytes(
  statusToken: string,
  paths: readonly Buffer[],
  oldMode = "100644",
  newMode = "100644",
  oldOid: string = A,
  newOid: string = B,
): Buffer {
  const header = Buffer.from(
    `:${oldMode} ${newMode} ${oldOid} ${newOid} ${statusToken}\0`,
    "ascii",
  );
  const parts: Buffer[] = [header];
  for (const p of paths) parts.push(p, Buffer.from([0]));
  return Buffer.concat(parts);
}
const pb = (s: string): Buffer => Buffer.from(s, "utf8");

interface FakeSpec {
  readonly sizes?: Readonly<Record<string, string>>;
  readonly patch?: string;
  readonly stderr?: string;
  readonly diffExit?: number;
  readonly preflightExit?: number;
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly received: Buffer[] = [];
  private closeEmitted = false;

  constructor(
    private readonly kind: "preflight" | "patch",
    private readonly spec: FakeSpec,
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.received.push(chunk));
    this.stdin.on("finish", () => {
      setImmediate(() => {
        if (this.kind === "preflight") {
          const queries = Buffer.concat(this.received)
            .toString("ascii")
            .split("\n")
            .filter((line) => line !== "");
          const lines = queries.map((oid) => {
            const size = this.spec.sizes?.[oid];
            return size === undefined ? `${oid} missing` : `${oid} blob ${size}`;
          });
          if (lines.length > 0) this.stdout.write(lines.join("\n") + "\n");
          this.stdout.end();
          this.stderr.end();
          this.emitClose(this.spec.preflightExit ?? 0);
        } else {
          if (this.spec.patch) this.stdout.write(this.spec.patch);
          if (this.spec.stderr) this.stderr.write(this.spec.stderr);
          this.stdout.end();
          this.stderr.end();
          this.emitClose(this.spec.diffExit ?? 0);
        }
      });
    });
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
  spec: FakeSpec,
  gitConfig: GitConfigInput = {},
): { runner: GitRunner; children: FakeChild[]; kinds: string[] } {
  const children: FakeChild[] = [];
  const kinds: string[] = [];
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
    const kind = args.includes("--batch-check")
      ? "preflight"
      : args.includes("diff-pairs")
        ? "patch"
        : "other";
    kinds.push(kind);
    const child = new FakeChild(kind === "patch" ? "patch" : "preflight", spec);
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
    kinds,
  };
}

function parse(buffer: Buffer) {
  return parseRawDiff(buffer, {
    maxRecords: 100,
    maxPathBytes: 4096,
    retainSpans: true,
  });
}

describe("readPatchFeed happy paths", () => {
  it("preflights, budgets, and feeds exactly the retained span bytes", async () => {
    const buffer = recordBytes("M", [pb("src/a.txt")]);
    const parsed = parse(buffer);
    const { runner, children, kinds } = makeRunner({
      sizes: { [A]: "10", [B]: "20" },
      patch: "PATCHBYTES",
    });
    const result = await readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []);
    expect(result.fed).toHaveLength(1);
    expect(result.synthesized).toEqual([]);
    expect(result.patch.toString("ascii")).toBe("PATCHBYTES");
    expect(kinds).toEqual(["preflight", "patch"]);
    expect(Buffer.concat(children[1]?.received ?? []).equals(buffer)).toBe(true);
    expect(Buffer.concat(children[0]?.received ?? []).toString("ascii")).toBe(`${A}\n${B}\n`);
  });

  it("returns an empty patch without spawning for an empty change set", async () => {
    const { runner, kinds } = makeRunner({});
    const result = await readPatchFeed(runner, Buffer.alloc(0), [], []);
    expect(result.patch.length).toBe(0);
    expect(result.fed).toEqual([]);
    expect(result.synthesized).toEqual([]);
    expect(kinds).toEqual([]);
  });

  it("is deterministic across repeated executions", async () => {
    const buffer = recordBytes("M", [pb("a.txt")]);
    const parsed = parse(buffer);
    const spec = { sizes: { [A]: "1", [B]: "2" }, patch: "P" };
    const first = await readPatchFeed(makeRunner(spec).runner, buffer, parsed.records, parsed.spans ?? []);
    const second = await readPatchFeed(makeRunner(spec).runner, buffer, parsed.records, parsed.spans ?? []);
    expect(second.patch.equals(first.patch)).toBe(true);
    expect(second.fed).toEqual(first.fed);
  });
});

describe("classification and synthesis (§9)", () => {
  it("synthesizes unknown/gitlink/typechange/symlink/mode-only/same-OID-RC and feeds only survivors", async () => {
    const survivor = recordBytes("M", [pb("keep.txt")], "100644", "100644", C, D);
    const buffer = Buffer.concat([
      recordBytes("X", [pb("x.txt")]),
      recordBytes("M", [pb("g.txt")], "160000", "160000", A, B),
      recordBytes("T", [pb("t.txt")], "100644", "120000", A, B),
      recordBytes("M", [pb("s.txt")], "120000", "120000", A, B),
      recordBytes("M", [pb("mode.txt")], "100644", "100755", A, A),
      recordBytes("R100", [pb("old.txt"), pb("new.txt")], "100644", "100644", A, A),
      survivor,
    ]);
    const parsed = parse(buffer);
    const { runner, kinds } = makeRunner({
      sizes: { [C]: "1", [D]: "1" },
      patch: "P",
    });
    const result = await readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []);
    expect(result.fed.map((r) => r.status)).toEqual(["M"]);
    const byDetail = new Map(result.synthesized.map((s) => [s.gapDetail, s.changeKind]));
    expect(byDetail.get("raw-status-X")).toBe("unsupported");
    expect(byDetail.get("mode-160000")).toBe("unsupported");
    expect(byDetail.get("status-T")).toBe("type-changed");
    expect(byDetail.get("mode-120000")).toBe("modified");
    expect(byDetail.get("same-oid-mode-change")).toBe("mode-only");
    expect(result.synthesized.some((s) => s.changeKind === "renamed" && s.gapDetail === null)).toBe(true);
    // Synthesized records are never preflighted: only survivor OIDs queried.
    expect(kinds).toEqual(["preflight", "patch"]);
  });

  it("rejects unmerged records with E_GIT_UNMERGED before preflight", async () => {
    const buffer = recordBytes("U", [pb("u.txt")]);
    const parsed = parse(buffer);
    const { runner, kinds } = makeRunner({});
    await expect(
      readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_GIT_UNMERGED" });
    expect(kinds).toEqual([]);
  });

  it.each([
    ["same-OID same-mode M", recordBytes("M", [pb("m.txt")], "100644", "100644", A, A)],
    ["A with present old side", recordBytes("A", [pb("a.txt")], "100644", "100644", A, B)],
    ["same-OID R with similarity 87", recordBytes("R087", [pb("o.txt"), pb("n.txt")], "100644", "100644", A, A)],
  ])("rejects consistency violation (%s) with E_GIT", async (_name, buffer) => {
    const parsed = parse(buffer);
    const { runner, kinds } = makeRunner({});
    await expect(
      readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_GIT" });
    expect(kinds).toEqual([]);
  });
});

describe("size limits and budget (§§11–12)", () => {
  it("synthesizes per-side oversize records as file-too-large and feeds nothing", async () => {
    const buffer = recordBytes("M", [pb("big.txt")]);
    const parsed = parse(buffer);
    const { runner, kinds } = makeRunner(
      { sizes: { [A]: "11", [B]: "1" }, patch: "P" },
      { maxBlobBytes: 10 },
    );
    const result = await readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []);
    expect(result.fed).toEqual([]);
    expect(result.patch.length).toBe(0);
    expect(result.synthesized).toEqual([
      expect.objectContaining({ changeKind: "modified", gapDetail: "blob-size-exceeds-maxBlobBytes" }),
    ]);
    expect(kinds).toEqual(["preflight"]);
  });

  it("feeds a side exactly at maxBlobBytes", async () => {
    const buffer = recordBytes("M", [pb("ok.txt")]);
    const parsed = parse(buffer);
    const { runner } = makeRunner(
      { sizes: { [A]: "10", [B]: "10" }, patch: "P" },
      { maxBlobBytes: 10 },
    );
    const result = await readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []);
    expect(result.fed).toHaveLength(1);
    expect(result.patch.toString("ascii")).toBe("P");
  });

  it("enforces the aggregate maxTotalBlobBytes budget before spawning diff-pairs", async () => {
    const buffer = Buffer.concat([
      recordBytes("M", [pb("a.txt")], "100644", "100644", A, B),
      recordBytes("M", [pb("b.txt")], "100644", "100644", C, D),
    ]);
    const parsed = parse(buffer);
    const over = makeRunner(
      { sizes: { [A]: "30", [B]: "30", [C]: "30", [D]: "30" }, patch: "P" },
      { maxTotalBlobBytes: 100 },
    );
    await expect(
      readPatchFeed(over.runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
    expect(over.kinds).toEqual(["preflight"]);

    const exact = makeRunner(
      { sizes: { [A]: "30", [B]: "30", [C]: "30", [D]: "30" }, patch: "P" },
      { maxTotalBlobBytes: 120 },
    );
    const result = await readPatchFeed(exact.runner, buffer, parsed.records, parsed.spans ?? []);
    expect(result.fed).toHaveLength(2);
  });

  it("propagates preflight missing-object failure atomically (no patch spawn)", async () => {
    const buffer = recordBytes("M", [pb("a.txt")]);
    const parsed = parse(buffer);
    const { runner, kinds } = makeRunner({ sizes: { [A]: "1" } }); // B missing
    await expect(
      readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_GIT_UNSUPPORTED" });
    expect(kinds).toEqual(["preflight"]);
  });
});

describe("patch execution contract (§28)", () => {
  it("rejects rc 0 with nonempty stderr at the caller level", async () => {
    const buffer = recordBytes("M", [pb("a.txt")]);
    const parsed = parse(buffer);
    const { runner } = makeRunner({ sizes: { [A]: "1", [B]: "1" }, patch: "P", stderr: "noise" });
    await expect(
      readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_GIT" });
  });

  it("rejects nonzero diff-pairs exit", async () => {
    const buffer = recordBytes("M", [pb("a.txt")]);
    const parsed = parse(buffer);
    const { runner } = makeRunner({ sizes: { [A]: "1", [B]: "1" }, patch: "P", diffExit: 3 });
    await expect(
      readPatchFeed(runner, buffer, parsed.records, parsed.spans ?? []),
    ).rejects.toMatchObject({ code: "E_GIT" });
  });

  it("validates spans before any preflight spawn", async () => {
    const buffer = Buffer.concat([
      recordBytes("M", [pb("a.txt")], "100644", "100644", A, B),
      recordBytes("M", [pb("b.txt")], "100644", "100644", C, D),
    ]);
    const parsed = parse(buffer);
    const swapped = [parsed.spans?.[1], parsed.spans?.[0]] as NonNullable<typeof parsed.spans>;
    const { runner, kinds } = makeRunner({ sizes: { [A]: "1", [B]: "1", [C]: "1", [D]: "1" } });
    await expect(
      readPatchFeed(runner, buffer, parsed.records, swapped),
    ).rejects.toMatchObject({ code: "E_GIT" });
    expect(kinds).toEqual([]);
  });
});
