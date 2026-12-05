import { describe, expect, it } from "vitest";
import { decodeRawPathBase64 } from "@changeimpact/git-intel";
import {
  compareRawDiffRecords,
  parseRawDiff,
  type RawDiffRecord,
} from "@changeimpact/git-intel";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);
const options = { maxRecords: 100, maxPathBytes: 4096 };

function bytes(raw: Buffer | string): Buffer {
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
}

function record(
  status: string,
  paths: readonly (string | Buffer)[],
  oldMode = "100644",
  newMode = "100644",
  oldOid = A,
  newOid = B,
): Buffer {
  const parts = [`:${oldMode} ${newMode} ${oldOid} ${newOid} ${status}`];
  const chunks: Buffer[] = [Buffer.from(parts[0] as string, "ascii")];
  for (const value of paths) {
    chunks.push(Buffer.from([0]));
    chunks.push(bytes(value));
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function parse(raw: Buffer | string, opts = options) {
  return parseRawDiff(bytes(raw), opts);
}

describe("Stage 2 raw diff parser", () => {
  it("accepts an empty buffer as an empty diff", () => {
    expect(parse("")).toEqual({ records: [], gaps: [], incomplete: false });
  });

  it("parses one-path statuses and maps sentinels independently", () => {
    const buffer = Buffer.concat([
      record("A", ["new.ts"], "000000", "100644", ZERO, ZERO),
      record("D", ["old.ts"], "100644", "000000", A, ZERO),
      record("M", ["mod.ts"], "100644", "100644", A, ZERO),
      record("T", ["type.ts"], "100644", "120000", A, B),
      record("U", ["conflict.ts"], "100644", "000000", A, ZERO),
      record("X", ["odd.ts"], "100644", "100644", A, B),
    ]);
    const result = parse(buffer);
    expect(result.records).toHaveLength(6);
    const add = result.records.find((r) => r.kind === "add");
    expect(add?.oldMode).toBeNull();
    expect(add?.oldOid).toBeNull();
    expect(add?.newMode).toBe("file");
    expect(add?.newOid).toBeNull();
    const del = result.records.find((r) => r.kind === "delete");
    expect(del?.newMode).toBeNull();
    expect(del?.newOid).toBeNull();
    const modify = result.records.find((r) => r.kind === "modify");
    expect(modify?.newMode).toBe("file");
    expect(modify?.newOid).toBeNull();
    expect((modify as Extract<RawDiffRecord, { kind: "modify" }>).dissimilarity).toBeNull();
    expect(result.records.find((r) => r.kind === "typechange")?.newMode).toBe("symlink");
    expect(result.records.find((r) => r.kind === "unmerged")?.status).toBe("U");
    expect(result.gaps).toEqual([{ code: "git-unknown-status", detail: "raw-status-X", count: 1 }]);
    expect(result.incomplete).toBe(true);
  });

  it("accepts synthetic both-mode-null additions and nullable R/C OIDs", () => {
    const buffer = Buffer.concat([
      record("A", ["both-null.ts"], "000000", "000000", ZERO, ZERO),
      record("R100", ["src.ts", "dst.ts"], "100644", "100644", A, ZERO),
      record("C097", ["copy-src.ts", "copy-dst.ts"], "000000", "100644", ZERO, ZERO),
    ]);
    const result = parse(buffer);
    expect(result.records).toHaveLength(3);
    const add = result.records.find((r) => r.kind === "add");
    expect(add?.newMode).toBeNull();
    const rename = result.records.find((r) => r.kind === "rename");
    expect(rename?.oldOid).toBe(A);
    expect(rename?.newOid).toBeNull();
    const copy = result.records.find((r) => r.kind === "copy");
    expect(copy?.oldOid).toBeNull();
    expect(copy?.newOid).toBeNull();
  });

  it("keeps source-then-destination order for R/C and dissimilarity for M", () => {
    const result = parse(
      Buffer.concat([
        record("R100", ["from.ts", "to.ts"]),
        record("C099", ["source.ts", "target.ts"]),
        record("M075", ["rewritten.ts"]),
      ]),
    );
    const rename = result.records.find((r) => r.kind === "rename") as Extract<
      RawDiffRecord,
      { kind: "rename" }
    >;
    expect(decodeRawPathBase64(rename.oldPath.rawBase64).toString()).toBe("from.ts");
    expect(decodeRawPathBase64(rename.newPath.rawBase64).toString()).toBe("to.ts");
    expect(rename.similarity).toBe(100);
    const copy = result.records.find((r) => r.kind === "copy") as Extract<
      RawDiffRecord,
      { kind: "copy" }
    >;
    expect(copy.similarity).toBe(99);
    const modify = result.records.find((r) => r.kind === "modify") as Extract<
      RawDiffRecord,
      { kind: "modify" }
    >;
    expect(modify.dissimilarity).toBe(75);
    expect("similarity" in modify).toBe(false);
  });

  it("preserves invalid UTF-8, backslashes, tabs and newlines", () => {
    const weird = Buffer.from([0xff, 0x5c, 0x09, 0x0a, 0x2e, 0x74, 0x73]);
    const result = parse(record("A", [weird], "000000", "100644", ZERO, B));
    const path = result.records[0] as Extract<RawDiffRecord, { kind: "add" }>;
    expect(decodeRawPathBase64(path.path.rawBase64)).toEqual(weird);
    expect(path.path.display).toContain("\\xff");
    expect(path.path.display).toContain("\\\\");
    expect(path.path.display).toContain("\\t");
    expect(path.path.display).toContain("\\n");
  });

  it("sorts by raw bytes deterministically across input permutations", () => {
    const records = [
      record("A", ["z.ts"], "000000", "100644", ZERO, A),
      record("D", ["a.ts"], "100644", "000000", A, ZERO),
      record("M", ["m.ts"]),
    ];
    const first = parse(Buffer.concat(records));
    const second = parse(Buffer.concat([records[2] as Buffer, records[0] as Buffer, records[1] as Buffer]));
    expect(first.records.map((r) => r.kind)).toEqual(second.records.map((r) => r.kind));
    const sorted = [...first.records].sort(compareRawDiffRecords);
    expect(sorted.map((r) => r.kind)).toEqual(first.records.map((r) => r.kind));
  });

  it("enforces record and path caps without truncation", () => {
    expect(() => parse(record("A", ["a.ts"], "000000", "100644", ZERO, B), { ...options, maxRecords: 0 })).toThrow(
      expect.objectContaining({ code: "E_USAGE" }),
    );
    expect(() => parse(Buffer.concat([record("A", ["a.ts"], "000000", "100644", ZERO, A), record("A", ["b.ts"], "000000", "100644", ZERO, B)]), { ...options, maxRecords: 1 })).toThrow(
      expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
    );
    expect(() => parse(record("A", ["x".repeat(10)], "000000", "100644", ZERO, B), { ...options, maxPathBytes: 9 })).toThrow(
      expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
    );
  });

  it("rejects malformed framing, modes, OIDs, scores and duplicates", () => {
    expect(() => parse("x")).toThrow(expect.objectContaining({ code: "E_GIT" }));
    expect(() => parse(record("A", ["a.ts"], "100777", "100644", ZERO, B))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    expect(() => parse(record("A", ["a.ts"], "000000", "100644", "xyz", B))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    expect(() => parse(record("R101", ["a.ts", "b.ts"]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    expect(() => parse(record("R", ["a.ts", "b.ts"]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    expect(() => parse(record("A", ["a.ts"]).subarray(0, 20))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    const duplicate = record("A", ["same.ts"], "000000", "100644", ZERO, A);
    expect(() => parse(Buffer.concat([duplicate, duplicate]))).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "duplicate-record" }) }),
    );
    expect(() =>
      parse(
        Buffer.concat([
          record("R100", ["x.ts", "same.ts"]),
          record("C100", ["y.ts", "same.ts"]),
        ]),
      ),
    ).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "duplicate-destination" }) }),
    );
    expect(() => parse(Buffer.concat([record("A", ["a.ts"], "000000", "100644", ZERO, A), Buffer.from("garbage")]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });
});
