import { describe, expect, it } from "vitest";
import { decodeRawPathBase64 } from "@changeimpact/git-intel";
import {
  comparePorcelainRecords,
  parsePorcelainStatus,
  type PorcelainStatusRecord,
} from "@changeimpact/git-intel";

const options = { maxRecords: 100, maxPathBytes: 4096 };

function encoded(xy: string, paths: readonly (string | Buffer)[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(xy, "ascii"), Buffer.from([0x20])];
  for (const path of paths) {
    chunks.push(Buffer.isBuffer(path) ? path : Buffer.from(path, "utf8"), Buffer.from([0]));
  }
  return Buffer.concat(chunks);
}

function parse(raw: Buffer, opts = options) {
  return parsePorcelainStatus(raw, opts);
}

describe("Stage 2 porcelain parser", () => {
  it("accepts every documented ordinary pair and the empirical DA pair", () => {
    const single = [
      " A", " M", " D", "M ", "MM", "MT", "MD", "T ", "TM", "TT", "TD",
      "A ", "AM", "AT", "AD", "D ", "??", "DA",
    ];
    const pairs = single.map((xy) => encoded(xy, [`path-${xy.replace(" ", "_")}.ts`]));
    const result = parse(Buffer.concat(pairs));
    expect(result.records).toHaveLength(single.length);
    expect(result.records.every((r) => r.originalPath === null)).toBe(true);
    expect(result.incomplete).toBe(false);
  });

  it("keeps R/C destination-first pairs intact", () => {
    const pairs = ["R ", "RM", "RT", "RD", "C ", "CM", "CT", "CD", " R", " C"];
    const result = parse(Buffer.concat(pairs.map((xy) => encoded(xy, [`dst-${xy.replace(" ", "_")}`, `src-${xy.replace(" ", "_")}`]))));
    expect(result.records).toHaveLength(pairs.length);
    for (const record of result.records) {
      expect(record.originalPath).not.toBeNull();
      const first = decodeRawPathBase64(record.path.rawBase64).toString();
      const second = decodeRawPathBase64(record.originalPath?.rawBase64 ?? "").toString();
      expect(first.startsWith("dst-")).toBe(true);
      expect(second.startsWith("src-")).toBe(true);
    }
  });

  it("accepts all seven documented unmerged pairs at parse time", () => {
    const pairs = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"];
    const result = parse(Buffer.concat(pairs.map((xy) => encoded(xy, [`conflict-${xy}.ts`]))));
    expect(result.records.filter((r) => r.kind === "unmerged")).toHaveLength(7);
    expect(result.incomplete).toBe(false);
  });

  it("treats unexpected !! as a preserved unknown-status gap", () => {
    const result = parse(encoded("!!", ["ignored.ts"]));
    expect(result.records[0]?.xy).toBe("!!");
    expect(result.gaps).toEqual([
      { code: "git-unknown-status", detail: "unexpected-ignored-record", count: 1 },
    ]);
    expect(result.incomplete).toBe(true);
  });

  it("reports unknown well-formed pairs without R/C as gaps", () => {
    const result = parse(encoded("  ", ["odd.ts"]));
    expect(result.records[0]).toMatchObject({ xy: "  ", kind: "unknown-status" });
    expect(result.gaps[0]).toMatchObject({ code: "git-unknown-status", detail: "unrecognized-porcelain-xy" });
    expect(result.incomplete).toBe(true);
  });

  it("fails closed for unknown pairs containing R or C", () => {
    for (const xy of ["MR", "RX", "XC", "!R"]) {
      expect(() => parse(encoded(xy, ["odd.ts"]))).toThrow(
        expect.objectContaining({
          code: "E_GIT",
          details: expect.objectContaining({ reason: "ambiguous-path-framing", xy }),
        }),
      );
    }
  });

  it("rejects malformed framing", () => {
    expect(() => parse(Buffer.from(" Mpath\0", "ascii"))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    ); // missing separator
    expect(() => parse(Buffer.from([0x20, 0x4d, 0x20, 0x61]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    ); // missing NUL
    expect(() => parse(encoded("M ", [""]))).toThrow(expect.objectContaining({ code: "E_GIT" }));
    expect(() => parse(Buffer.from([0x01, 0x4d, 0x20, 0x61, 0]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    expect(() => parse(encoded("R ", ["only.ts"]))).toThrow(expect.objectContaining({ code: "E_GIT" }));
    expect(() => parse(Buffer.concat([encoded("M ", ["a.ts"]), Buffer.from("garbage")]))).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("preserves invalid UTF-8 and unusual path bytes", () => {
    const weird = Buffer.from([0xff, 0x5c, 0x09, 0x0a, 0x2e, 0x74, 0x73]);
    const result = parse(encoded("??", [weird]));
    expect(decodeRawPathBase64(result.records[0]?.path.rawBase64 ?? "")).toEqual(weird);
    expect(result.records[0]?.kind).toBe("untracked");
  });

  it("enforces caps and deterministic byte-wise ordering", () => {
    expect(() => parse(encoded("M ", ["a.ts"]), { ...options, maxRecords: 0 })).toThrow(
      expect.objectContaining({ code: "E_USAGE" }),
    );
    expect(() =>
      parse(Buffer.concat([encoded("M ", ["a.ts"]), encoded("M ", ["b.ts"])]), { ...options, maxRecords: 1 }),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
    expect(() => parse(encoded("M ", ["x".repeat(10)]), { ...options, maxPathBytes: 9 })).toThrow(
      expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
    );
    const a = encoded("M ", ["b.ts"]);
    const b = encoded("M ", ["a.ts"]);
    expect(parse(Buffer.concat([a, b])).records.map((r) => decodeRawPathBase64(r.path.rawBase64).toString())).toEqual(
      parse(Buffer.concat([b, a])).records.map((r) => decodeRawPathBase64(r.path.rawBase64).toString()),
    );
    const records = parse(Buffer.concat([a, b])).records as readonly PorcelainStatusRecord[];
    expect([...records].sort(comparePorcelainRecords)).toEqual(records);
  });

  it("rejects duplicates and conflicting statuses", () => {
    const duplicate = encoded("M ", ["same.ts"]);
    expect(() => parse(Buffer.concat([duplicate, duplicate]))).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "duplicate-record" }) }),
    );
    expect(() => parse(Buffer.concat([encoded("M ", ["same.ts"]), encoded("A ", ["same.ts"])]))).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "conflicting-status-path" }) }),
    );
  });
});
