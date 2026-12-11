import { describe, expect, it } from "vitest";
import {
  parseRawDiff,
  validateRawDiffSpans,
  type RawDiffParseResult,
  type RawDiffRecord,
  type RawDiffSpan,
} from "@changeimpact/git-intel";
import { ChangeImpactError } from "@changeimpact/core";

/**
 * ADR-030 §8 span retention: opt-in byte spans paired with records before
 * canonical sorting, exact tiling and per-span reparse validation.
 * Fixtures are byte-built `git diff --raw -z` records.
 */

const Z40 = "0".repeat(40);
const A40 = "a".repeat(40);
const B40 = "b".repeat(40);
const C40 = "c".repeat(40);
const OPTS = { maxRecords: 100, maxPathBytes: 4096, retainSpans: true } as const;

function recordBytes(
  statusToken: string,
  paths: readonly Buffer[],
  oldMode = "100644",
  newMode = "100644",
  oldOid: string = A40,
  newOid: string = B40,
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

function expectGitReason(fn: () => unknown, reason: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ChangeImpactError);
    const err = error as ChangeImpactError;
    expect(err.code).toBe("E_GIT");
    expect(err.details).toMatchObject({ reason });
    return;
  }
  throw new Error(`expected E_GIT/${reason}`);
}

function spanBytes(buffer: Buffer, span: RawDiffSpan): Buffer {
  return buffer.subarray(span.start, span.end);
}

describe("span retention basics", () => {
  it("returns no spans by default and preserves Stage 2 results", () => {
    const buf = recordBytes("M", [pb("a.txt")]);
    const plain = parseRawDiff(buf, { maxRecords: 10, maxPathBytes: 4096 });
    const retained = parseRawDiff(buf, OPTS);
    expect(plain.spans).toBeUndefined();
    expect(retained.records).toEqual(plain.records);
    expect(retained.gaps).toEqual(plain.gaps);
    expect(retained.incomplete).toBe(plain.incomplete);
  });

  it("treats an empty buffer as a valid no-change result with empty spans", () => {
    const result = parseRawDiff(Buffer.alloc(0), OPTS);
    expect(result.records).toEqual([]);
    expect(result.spans).toEqual([]);
    expect(result.incomplete).toBe(false);
    expect(() =>
      validateRawDiffSpans(Buffer.alloc(0), [], [], { maxPathBytes: 4096 }),
    ).not.toThrow();
  });

  it("retains the exact single-record span", () => {
    const buf = recordBytes("M", [pb("src/a.txt")]);
    const result = parseRawDiff(buf, OPTS);
    expect(result.records).toHaveLength(1);
    expect(result.spans).toEqual([{ start: 0, end: buf.length }]);
    expect(spanBytes(buf, result.spans?.[0] as RawDiffSpan).equals(buf)).toBe(true);
  });

  it("keeps record-span pairing correct after canonical sorting", () => {
    const mRec = recordBytes("M", [pb("b.txt")]);
    const aRec = recordBytes("A", [pb("a.txt")], "000000", "100644", Z40, C40);
    const dRec = recordBytes("D", [pb("c.txt")], "100644", "000000", C40, Z40);
    const buf = Buffer.concat([mRec, aRec, dRec]); // deliberately unsorted
    const result = parseRawDiff(buf, OPTS);
    expect(result.records.map((r) => r.status)).toEqual(["A", "M", "D"]);
    const spans = result.spans as readonly RawDiffSpan[];
    // Each sorted record's span still slices its own original bytes.
    expect(spanBytes(buf, spans[0] as RawDiffSpan).equals(aRec)).toBe(true);
    expect(spanBytes(buf, spans[1] as RawDiffSpan).equals(mRec)).toBe(true);
    expect(spanBytes(buf, spans[2] as RawDiffSpan).equals(dRec)).toBe(true);
    expect(spans[0]).toEqual({ start: mRec.length, end: mRec.length + aRec.length });
    expect(spans[1]).toEqual({ start: 0, end: mRec.length });
    expect(spans[2]).toEqual({
      start: mRec.length + aRec.length,
      end: mRec.length + aRec.length + dRec.length,
    });
  });

  it("is deterministic across repeated parses", () => {
    const buf = Buffer.concat([
      recordBytes("R100", [pb("old.txt"), pb("new.txt")]),
      recordBytes("M042", [pb("mid.txt" )]),
    ]);
    const first = parseRawDiff(buf, OPTS);
    const second = parseRawDiff(buf, OPTS);
    expect(second).toEqual(first);
  });
});

describe("every record kind retains a reparse-equal span", () => {
  const cases: ReadonlyArray<{
    name: string;
    status: string;
    paths: readonly Buffer[];
    kind: RawDiffRecord["kind"];
    modes?: readonly [string, string];
    oids?: readonly [string, string];
    nuls: number;
  }> = [
    { name: "add", status: "A", paths: [pb("a.txt")], kind: "add", modes: ["000000", "100644"], oids: [Z40, A40], nuls: 2 },
    { name: "delete", status: "D", paths: [pb("d.txt")], kind: "delete", modes: ["100644", "000000"], oids: [A40, Z40], nuls: 2 },
    { name: "modify", status: "M", paths: [pb("m.txt")], kind: "modify", nuls: 2 },
    { name: "modify dissimilarity", status: "M042", paths: [pb("m.txt")], kind: "modify", nuls: 2 },
    { name: "typechange", status: "T", paths: [pb("t.txt")], kind: "typechange", modes: ["100644", "120000"], nuls: 2 },
    { name: "unmerged", status: "U", paths: [pb("u.txt")], kind: "unmerged", nuls: 2 },
    { name: "unknown", status: "X", paths: [pb("x.txt")], kind: "unknown", nuls: 2 },
    { name: "rename", status: "R100", paths: [pb("old.txt"), pb("new.txt")], kind: "rename", nuls: 3 },
    { name: "copy", status: "C087", paths: [pb("src.txt"), pb("dst.txt")], kind: "copy", nuls: 3 },
  ];

  for (const c of cases) {
    it(`retains ${c.name} with correct framing`, () => {
      const buf = recordBytes(
        c.status,
        c.paths,
        c.modes?.[0] ?? "100644",
        c.modes?.[1] ?? "100644",
        c.oids?.[0] ?? A40,
        c.oids?.[1] ?? B40,
      );
      const result: RawDiffParseResult = parseRawDiff(buf, OPTS);
      expect(result.records).toHaveLength(1);
      expect(result.records[0]?.kind).toBe(c.kind);
      const span = result.spans?.[0] as RawDiffSpan;
      expect(span).toEqual({ start: 0, end: buf.length });
      expect([...spanBytes(buf, span)].filter((b) => b === 0)).toHaveLength(c.nuls);
      if (c.kind === "unknown") {
        expect(result.gaps).toEqual([
          { code: "git-unknown-status", detail: "raw-status-X", count: 1 },
        ]);
        expect(result.incomplete).toBe(true);
      }
    });
  }
});

describe("rename/copy two-path spans", () => {
  it("covers both pathnames and the internal NUL separator", () => {
    const oldBytes = pb("dir/old name.txt");
    const newBytes = pb("other/new\tname.txt");
    const buf = recordBytes("R095", [oldBytes, newBytes]);
    const result = parseRawDiff(buf, OPTS);
    const rec = result.records[0];
    expect(rec?.kind).toBe("rename");
    if (rec?.kind !== "rename") throw new Error("expected rename");
    expect(Buffer.from(rec.oldPath.rawBase64, "base64").equals(oldBytes)).toBe(true);
    expect(Buffer.from(rec.newPath.rawBase64, "base64").equals(newBytes)).toBe(true);
    const span = result.spans?.[0] as RawDiffSpan;
    const bytes = spanBytes(buf, span);
    // Suffix after the header-minus-nul: old \0 new \0
    expect(bytes.subarray(bytes.length - oldBytes.length - 1 - newBytes.length - 1).equals(
      Buffer.concat([oldBytes, Buffer.from([0]), newBytes, Buffer.from([0])]),
    )).toBe(true);
  });
});

describe("arbitrary raw path bytes", () => {
  it("preserves non-ASCII and invalid UTF-8 path bytes exactly", () => {
    const pathBytes = Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9, 0x2d, 0xe9, 0x2e, 0x74, 0x78, 0x74]);
    const buf = recordBytes("M", [pathBytes]);
    const result = parseRawDiff(buf, OPTS);
    const rec = result.records[0];
    if (rec?.kind !== "modify") throw new Error("expected modify");
    expect(Buffer.from(rec.path.rawBase64, "base64").equals(pathBytes)).toBe(true);
    expect(result.spans).toEqual([{ start: 0, end: buf.length }]);
  });

  it("preserves tab and newline bytes inside pathnames", () => {
    const pathBytes = Buffer.from("a\tb\nc.txt", "utf8");
    const buf = recordBytes("M", [pathBytes]);
    const result = parseRawDiff(buf, OPTS);
    const rec = result.records[0];
    if (rec?.kind !== "modify") throw new Error("expected modify");
    expect(Buffer.from(rec.path.rawBase64, "base64").equals(pathBytes)).toBe(true);
  });
});

describe("malformed inputs still fail with E_GIT", () => {
  it("rejects a truncated header and an unterminated path", () => {
    const good = recordBytes("M", [pb("a.txt")]);
    const truncatedHeader = good.subarray(0, 20);
    expectGitReason(() => parseRawDiff(truncatedHeader, OPTS), "truncated-header");
    const truncatedPath = good.subarray(0, good.length - 2);
    expect(() => parseRawDiff(truncatedPath, OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });
});

describe("validateRawDiffSpans failure modes", () => {
  function twoRecordSetup(): {
    buffer: Buffer;
    records: readonly RawDiffRecord[];
    spans: readonly RawDiffSpan[];
  } {
    const a = recordBytes("A", [pb("a.txt")], "000000", "100644", Z40, A40);
    const m = recordBytes("M", [pb("b.txt")]);
    const buffer = Buffer.concat([m, a]); // sorted output: A then M
    const parsed = parseRawDiff(buffer, OPTS);
    return { buffer, records: parsed.records, spans: parsed.spans as readonly RawDiffSpan[] };
  }

  const opts = { maxPathBytes: 4096 };

  it("accepts the retained pairing", () => {
    const { buffer, records, spans } = twoRecordSetup();
    expect(() => validateRawDiffSpans(buffer, records, spans, opts)).not.toThrow();
  });

  it("detects a count mismatch", () => {
    const { buffer, records, spans } = twoRecordSetup();
    expectGitReason(
      () => validateRawDiffSpans(buffer, records, spans.slice(0, 1), opts),
      "span-count-mismatch",
    );
  });

  it("detects a coverage gap at the buffer start", () => {
    const { buffer, records, spans } = twoRecordSetup();
    // Drop the first span's record so tiling starts past byte 0.
    expectGitReason(
      () =>
        validateRawDiffSpans(buffer, records.slice(1), spans.slice(1), opts),
      "span-gap",
    );
  });

  it("detects overlapping spans", () => {
    const { buffer, records, spans } = twoRecordSetup();
    const duplicated = [spans[1], spans[1]] as readonly RawDiffSpan[];
    expectGitReason(
      () => validateRawDiffSpans(buffer, records, duplicated, opts),
      "span-overlap",
    );
  });

  it("detects out-of-bounds spans", () => {
    const { buffer, records, spans } = twoRecordSetup();
    const bad = spans.map((s, i) =>
      i === 0 ? { start: s.start, end: buffer.length + 1 } : s,
    );
    expectGitReason(
      () => validateRawDiffSpans(buffer, records, bad, opts),
      "span-out-of-bounds",
    );
  });

  it("detects bad framing (span not starting at ':')", () => {
    const { buffer, records, spans } = twoRecordSetup();
    const bad = spans.map((s, i) =>
      i === 0 ? { start: s.start + 1, end: s.end } : s,
    );
    expectGitReason(
      () => validateRawDiffSpans(buffer, records, bad, opts),
      "span-framing",
    );
  });

  it("detects incorrect record-span association via reparse", () => {
    const { buffer, records, spans } = twoRecordSetup();
    const swapped = [spans[1], spans[0]] as readonly RawDiffSpan[];
    expectGitReason(
      () => validateRawDiffSpans(buffer, records, swapped, opts),
      "span-reparse-mismatch",
    );
  });
});

describe("F2 boundary cases", () => {
  it("accepts a pathname of exactly maxPathBytes and rejects one byte more", () => {
    const optsExact = { maxRecords: 10, maxPathBytes: 8, retainSpans: true } as const;
    const exactPath = Buffer.from("12345678", "utf8"); // 8 bytes
    const okBuffer = recordBytes("M", [exactPath]);
    const result = parseRawDiff(okBuffer, optsExact);
    expect(result.spans).toEqual([{ start: 0, end: okBuffer.length }]);
    const rec = result.records[0];
    if (rec?.kind !== "modify") throw new Error("expected modify");
    expect(Buffer.from(rec.path.rawBase64, "base64").equals(exactPath)).toBe(true);

    const overBuffer = recordBytes("M", [Buffer.from("123456789", "utf8")]); // 9 bytes
    try {
      parseRawDiff(overBuffer, optsExact);
      throw new Error("expected E_LIMIT_EXCEEDED");
    } catch (error) {
      expect((error as ChangeImpactError).code).toBe("E_LIMIT_EXCEEDED");
    }
  });

  it("rejects trailing garbage after the final record with E_GIT and no partial result", () => {
    const good = recordBytes("M", [pb("a.txt")]);
    const withGarbage = Buffer.concat([good, Buffer.from("XYZ", "ascii")]);
    expectGitReason(() => parseRawDiff(withGarbage, OPTS), "missing-prefix");
    const withPartialHeader = Buffer.concat([good, Buffer.from(":100644 100", "ascii")]);
    expect(() => parseRawDiff(withPartialHeader, OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });
});
