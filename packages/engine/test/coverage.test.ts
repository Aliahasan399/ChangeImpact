import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCoverage, runChangeAnalysis } from "@changeimpact/engine";
import type {
  AnalysisArtifacts,
  ScanManifest,
  ScannedFile,
  SymbolNode,
} from "@changeimpact/core";

/**
 * P4-2 coverage ingestion (ADR-031 R6): strict Istanbul/V8 adapters,
 * safe path normalization, stale handling, symbol mapping, caps.
 */

const A_CONTENT = "export function a(): number {\n  return 1;\n}\n";
const B_CONTENT = "export const b = 2;\n";

function symbol(
  p: string,
  name: string,
  lines: [number, number],
  offsets: [number, number],
): SymbolNode {
  return {
    id: `symbol:${p}#${name}@${offsets[0]}:function`,
    fileId: `file:${p}`,
    path: p,
    name,
    qualifiedName: name,
    kind: "function",
    exported: true,
    defaultExport: false,
    startLine: lines[0],
    startColumn: 0,
    endLine: lines[1],
    endColumn: 1,
    startOffset: offsets[0],
    endOffset: offsets[1],
    signatureHash: "a".repeat(64),
    bodyHash: "b".repeat(64),
  };
}

function manifest(files: Record<string, string>, root = "/virtual"): ScanManifest {
  const scanned: ScannedFile[] = Object.entries(files).map(([p, content]) => ({
    path: p,
    language: "typescript",
    role: "source",
    isTest: false,
    size: Buffer.byteLength(content),
    contentHash: createHash("sha256").update(content).digest("hex"),
    content,
  }));
  return { root, files: scanned, gaps: [], scannerVersion: "0.1.0" };
}

function artifacts(symbols: SymbolNode[]): AnalysisArtifacts {
  return {
    files: [],
    symbols,
    edges: [],
    gaps: [],
    stats: {
      fileCount: 0,
      symbolCount: symbols.length,
      edgeCount: 0,
      fileEdgeCount: 0,
      symbolEdgeCount: 0,
      externalImports: 0,
      unresolvedImports: 0,
    },
    analyzerVersion: "0.1.0",
  };
}

function istanbulFile(
  statements: { line: number; count: number }[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const statementMap: Record<string, unknown> = {};
  const s: Record<string, number> = {};
  statements.forEach((st, i) => {
    statementMap[String(i)] = {
      start: { line: st.line, column: 0 },
      end: { line: st.line, column: 10 },
    };
    s[String(i)] = st.count;
  });
  return { statementMap, s, fnMap: {}, f: {}, branchMap: {}, b: {}, ...extra };
}

const bytes = (value: unknown): Uint8Array =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");

describe("parseCoverage (istanbul)", () => {
  const man = manifest({ "src/a.ts": A_CONTENT, "src/b.ts": B_CONTENT });
  const symA = symbol("src/a.ts", "a", [1, 3], [0, A_CONTENT.length]);
  const symB = symbol("src/b.ts", "b", [1, 1], [0, B_CONTENT.length]);

  it("maps statement coverage to symbols and files", () => {
    const artifact = {
      "/virtual/src/a.ts": istanbulFile([
        { line: 1, count: 2 },
        { line: 2, count: 0 },
        { line: 3, count: 1 },
      ]),
      "src/b.ts": istanbulFile([{ line: 1, count: 0 }]),
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA, symB]));
    expect(result).toMatchObject({ status: "valid", format: "istanbul" });
    expect(result.artifactDigest).toMatch(/^[0-9a-f]{64}$/);
    const byPath = new Map(result.files.map((f) => [f.path, f]));
    expect(byPath.get("src/a.ts")?.fraction).toBeCloseTo(2 / 3);
    expect(byPath.get("src/b.ts")?.fraction).toBe(0);
    const bySymbol = new Map(result.symbols.map((s) => [s.symbolId, s]));
    expect(bySymbol.get(symA.id)).toMatchObject({
      fraction: 2 / 3,
      state: "partially-mapped",
      provenance: "runtime-observed",
    });
    expect(bySymbol.get(symB.id)).toMatchObject({ fraction: 0, state: "observed-uncovered" });
  });

  it("marks sourceHash mismatches stale (sha256 and sha1 accepted)", () => {
    const goodHash = createHash("sha256").update(A_CONTENT).digest("hex");
    const fresh = parseCoverage(
      { bytes: bytes({ "src/a.ts": istanbulFile([{ line: 1, count: 1 }], { sourceHash: goodHash }) }) },
      man,
      artifacts([symA]),
    );
    expect(fresh.symbols[0]?.state).not.toBe("stale");
    const stale = parseCoverage(
      { bytes: bytes({ "src/a.ts": istanbulFile([{ line: 1, count: 1 }], { sourceHash: "0".repeat(64) }) }) },
      man,
      artifacts([symA]),
    );
    expect(stale.symbols[0]?.state).toBe("stale");
    expect(stale.files[0]?.stale).toBe(true);
  });

  it("rejects malformed artifacts and unsupported structures typed", () => {
    expect(() =>
      parseCoverage({ bytes: bytes("{not json") }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
    expect(() => parseCoverage({ bytes: bytes({}) }, man, artifacts([]))).toThrow(
      expect.objectContaining({ code: "E_COVERAGE_UNSUPPORTED" }),
    );
    expect(() =>
      parseCoverage({ bytes: bytes({ result: [] }), format: "istanbul" }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_UNSUPPORTED" }));
    expect(() =>
      parseCoverage(
        { bytes: bytes({ "src/a.ts": istanbulFile([{ line: 1, count: -1 }]) }) },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
    expect(() =>
      parseCoverage(
        { bytes: bytes({ "src/a.ts": { statementMap: { "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } }, s: {} } }) },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
  });

  it("enforces byte caps and validates the cap option", () => {
    const artifact = bytes({ "src/a.ts": istanbulFile([{ line: 1, count: 1 }]) });
    expect(() =>
      parseCoverage({ bytes: artifact, maxBytes: 16 }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
    expect(() =>
      parseCoverage({ bytes: artifact, maxBytes: 0 }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_USAGE" }));
  });

  it("gaps escaping and unmatched entries without leaking absolute paths", () => {
    const artifact = {
      "/etc/passwd": istanbulFile([{ line: 1, count: 1 }]),
      "../evil.ts": istanbulFile([{ line: 1, count: 1 }]),
      "src/missing.ts": istanbulFile([{ line: 1, count: 1 }]),
      "webpack://app/src/a.ts": istanbulFile([{ line: 1, count: 1 }]),
      "src/a.ts": istanbulFile([{ line: 1, count: 1 }]),
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA]));
    expect(result.status).toBe("partially-mapped");
    expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    const codes = result.gaps.map((g) => g.code);
    expect(codes).toContain("path-escape");
    expect(codes).toContain("file-not-in-manifest");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("/etc/passwd");
    expect(serialized).not.toContain("webpack://");
  });

  it("normalizes Windows drive paths against the root", () => {
    const winMan = manifest({ "src/a.ts": A_CONTENT }, "D:/repo");
    const artifact = { "D:\\repo\\src\\a.ts": istanbulFile([{ line: 1, count: 1 }]) };
    const result = parseCoverage({ bytes: bytes(artifact) }, winMan, artifacts([symA]));
    expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(result.gaps).toEqual([]);
  });

  it("dedupes normalized duplicate entries (first wins by sorted key)", () => {
    const artifact = {
      "/virtual/src/a.ts": istanbulFile([{ line: 1, count: 0 }]),
      "src/a.ts": istanbulFile([{ line: 1, count: 5 }]),
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA]));
    expect(result.files).toHaveLength(1);
    expect(result.files[0]?.fraction).toBe(0);
    expect(result.gaps).toEqual([
      expect.objectContaining({ code: "scan-error", detail: "duplicate-coverage-entry" }),
    ]);
  });
});

describe("parseCoverage validation branches", () => {
  const man = manifest({ "src/a.ts": A_CONTENT });
  const symA = symbol("src/a.ts", "a", [1, 3], [0, A_CONTENT.length]);

  it("rejects explicit-format mismatches and malformed ranges typed", () => {
    expect(() =>
      parseCoverage({ bytes: bytes({ result: [] }), format: "istanbul" }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_UNSUPPORTED" }));
    expect(() =>
      parseCoverage({ bytes: bytes({ "src/a.ts": istanbulFile([{ line: 1, count: 1 }]) }), format: "v8" }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_UNSUPPORTED" }));
    expect(() =>
      parseCoverage(
        {
          bytes: bytes({
            "src/a.ts": {
              statementMap: { "0": { start: { line: 3, column: 0 }, end: { line: 1, column: 0 } } },
              s: { "0": 1 },
            },
          }),
        },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
    expect(() =>
      parseCoverage(
        { bytes: bytes({ "src/a.ts": { ...istanbulFile([{ line: 1, count: 1 }]), f: { "0": -2 } } }) },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
    expect(() =>
      parseCoverage(
        { bytes: bytes({ "src/a.ts": { ...istanbulFile([{ line: 1, count: 1 }]), b: { "0": [1, "x"] } } }) },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
    expect(() =>
      parseCoverage({ bytes: bytes({ result: [{ url: 42, functions: [] }] }) }, man, artifacts([])),
    ).toThrow(expect.objectContaining({ code: "E_COVERAGE_INVALID" }));
  });

  it("handles empty-statement files, zero-span symbols, and localhost file URLs", () => {
    const emptySym = symbol("src/a.ts", "empty", [1, 1], [0, 0]);
    const artifact = {
      "src/a.ts": istanbulFile([]),
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA, emptySym]));
    expect(result.files[0]?.fraction).toBeNull();
    expect(result.symbols.find((s) => s.symbolId === emptySym.id)?.state).toBe("no-coverage-data");

    const v8 = {
      result: [
        {
          scriptId: "1",
          url: "file://localhost/virtual/src/a.ts",
          functions: [
            { functionName: "a", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 5, count: 1 }] },
          ],
        },
        {
          scriptId: "2",
          url: "webpack://app/src/a.ts",
          functions: [],
        },
      ],
    };
    const v8Result = parseCoverage({ bytes: bytes(v8) }, man, artifacts([symA, emptySym]));
    expect(v8Result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(v8Result.symbols.find((s) => s.symbolId === emptySym.id)?.fraction).toBeNull();
    expect(v8Result.gaps).toEqual([
      expect.objectContaining({ code: "file-not-in-manifest", detail: "coverage-url-not-a-file-path" }),
    ]);
  });

  it("decodes percent-encoded paths and merges duplicate V8 entries", () => {
    const spaced = manifest({ "src/my file.ts": "export const q = 1;\n" });
    const artifact = {
      result: [
        {
          scriptId: "1",
          url: "file:///virtual/src/my%20file.ts",
          functions: [
            { functionName: "q", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 5, count: 1 }] },
          ],
        },
        {
          scriptId: "1",
          url: "file:///virtual/src/my%20file.ts",
          functions: [
            { functionName: "q", isBlockCoverage: true, ranges: [{ startOffset: 5, endOffset: 10, count: 1 }] },
          ],
        },
      ],
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, spaced, artifacts([]));
    expect(result.files.map((f) => [f.path, f.fraction])).toEqual([["src/my file.ts", expect.any(Number)]]);
    expect(result.gaps).toEqual([]);
  });
});

describe("parseCoverage path/detection hardening", () => {
  const man = manifest({ "src/a.ts": A_CONTENT });
  const symA = symbol("src/a.ts", "a", [1, 3], [0, A_CONTENT.length]);

  it("normalizes dot segments in absolute paths and gaps escapes", () => {
    const artifact = {
      "/virtual/../etc/passwd": istanbulFile([{ line: 1, count: 1 }]),
      "/virtual/src/../src/a.ts": istanbulFile([{ line: 1, count: 1 }]),
      "/virtual//src/a.ts": istanbulFile([{ line: 1, count: 1 }]),
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA]));
    expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(result.gaps).toEqual([
      expect.objectContaining({ code: "path-escape" }),
      expect.objectContaining({ code: "scan-error", detail: "duplicate-coverage-entry" }),
    ]);
    expect(JSON.stringify(result)).not.toContain("../etc");
  });

  it("maps file:///C:/ V8 URLs and file:/ forms against a drive root", () => {
    const winMan = manifest({ "src/a.ts": A_CONTENT }, "D:/repo");
    for (const url of ["file:///D:/repo/src/a.ts", "file:/D:/repo/src/a.ts", "file:D:/repo/src/a.ts"]) {
      const artifact = {
        result: [
          {
            scriptId: "1",
            url,
            functions: [
              { functionName: "a", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 2, count: 1 }] },
            ],
          },
        ],
      };
      const result = parseCoverage({ bytes: bytes(artifact) }, winMan, artifacts([symA]));
      expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    }
  });

  it("rejects hybrid auto artifacts and unknown format strings", () => {
    const hybrid = { result: [], "src/a.ts": istanbulFile([{ line: 1, count: 1 }]) };
    expect(() => parseCoverage({ bytes: bytes(hybrid) }, man, artifacts([]))).toThrow(
      expect.objectContaining({ code: "E_COVERAGE_UNSUPPORTED" }),
    );
    expect(() =>
      parseCoverage(
        { bytes: bytes({ result: [] }), format: "bogus" as never },
        man,
        artifacts([]),
      ),
    ).toThrow(expect.objectContaining({ code: "E_USAGE" }));
  });

  it("pins V8 offset units with non-ASCII content (UTF-16 indices)", () => {
    const content = "// 😀é\n" + A_CONTENT;
    const sym = symbol("src/a.ts", "a", [2, 4], [content.indexOf("export"), content.length]);
    const manLocal = manifest({ "src/a.ts": content });
    const start = content.indexOf("export");
    const artifact = {
      result: [
        {
          scriptId: "1",
          url: "file:///virtual/src/a.ts",
          functions: [
            {
              functionName: "a",
              isBlockCoverage: true,
              ranges: [{ startOffset: start, endOffset: start + 5, count: 1 }],
            },
          ],
        },
      ],
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, manLocal, artifacts([sym]));
    expect(result.symbols[0]?.fraction).toBeCloseTo(5 / (content.length - start));
  });

  it("does not percent-decode Istanbul plain-path keys", () => {
    const manLocal = manifest({ "src/a%20b.ts": "export const q = 1;\n", "src/a b.ts": "export const w = 2;\n" });
    const artifact = { "src/a%20b.ts": istanbulFile([{ line: 1, count: 1 }]) };
    const result = parseCoverage({ bytes: bytes(artifact) }, manLocal, artifacts([]));
    expect(result.files.map((f) => f.path)).toEqual(["src/a%20b.ts"]);
  });
});

describe("parseCoverage (v8)", () => {
  const man = manifest({ "src/a.ts": A_CONTENT });
  const symA = symbol("src/a.ts", "a", [1, 3], [0, A_CONTENT.length]);

  it("maps covered byte ranges to symbols", () => {
    const artifact = {
      result: [
        {
          scriptId: "1",
          url: "file:///virtual/src/a.ts",
          functions: [
            {
              functionName: "a",
              isBlockCoverage: true,
              ranges: [
                { startOffset: 0, endOffset: 10, count: 1 },
                { startOffset: 10, endOffset: A_CONTENT.length, count: 0 },
              ],
            },
          ],
        },
      ],
    };
    const result = parseCoverage({ bytes: bytes(artifact) }, man, artifacts([symA]));
    expect(result.format).toBe("v8");
    expect(result.symbols[0]?.fraction).toBeCloseTo(10 / A_CONTENT.length);
    expect(result.symbols[0]?.state).toBe("partially-mapped");
    expect(result.files[0]?.fraction).toBeCloseTo(10 / A_CONTENT.length);
  });

  it("rejects invalid ranges and counters", () => {
    const bad = {
      result: [
        {
          scriptId: "1",
          url: "file:///virtual/src/a.ts",
          functions: [
            { functionName: "a", isBlockCoverage: true, ranges: [{ startOffset: 5, endOffset: 2, count: 1 }] },
          ],
        },
      ],
    };
    expect(() => parseCoverage({ bytes: bytes(bad) }, man, artifacts([symA]))).toThrow(
      expect.objectContaining({ code: "E_COVERAGE_INVALID" }),
    );
  });
});

describe("coverage integration via runChangeAnalysis", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort.
      }
    }
  });

  function git(cwd: string, ...args: string[]): string {
    const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  }

  it("parses supplied coverage, shapes test-gap states, and hashes identity", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-cov-"));
    dirs.push(dir);
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    const write = (rel: string, content: string) => {
      const dest = path.join(dir, ...rel.split("/"));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    };
    write("src/util.ts", "export function util(): number {\n  return 1;\n}\n");
    write(
      "src/service.ts",
      "import { util } from \"./util.js\";\n\nexport function service(): number {\n  return util();\n}\n",
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    write("src/util.ts", "export function util(): number {\n  return 2;\n}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    const head = git(dir, "rev-parse", "HEAD");

    const rootPosix = dir.replaceAll("\\", "/");
    const artifact = bytes({
      [`${rootPosix}/src/service.ts`]: istanbulFile([
        { line: 3, count: 1 },
        { line: 4, count: 1 },
      ]),
      [`${rootPosix}/src/util.ts`]: istanbulFile([
        { line: 1, count: 1 },
        { line: 2, count: 0 },
      ]),
    });

    const without = await runChangeAnalysis({ root: dir, base, head, comparison: "direct" });
    expect(without.coverage.status).toBe("not-provided");
    expect(without.testIntelligence.testGaps.every((g) => g.coverageState === "not-provided")).toBe(true);

    const withCoverage = await runChangeAnalysis({
      root: dir,
      base,
      head,
      comparison: "direct",
      coverage: { bytes: artifact },
    });
    expect(withCoverage.coverage.status).toBe("valid");
    expect(withCoverage.coverage.format).toBe("istanbul");
    expect(withCoverage.coverage.symbols.length).toBeGreaterThan(0);
    // Service finding test-gap now reflects runtime-observed coverage.
    const serviceGap = withCoverage.testIntelligence.testGaps.find(
      (g) => g.targetPath === "src/service.ts",
    );
    expect(serviceGap?.coverageState).toBe("observed-covered");
    // Coverage is content-affecting: identity changes; stable across repeats.
    expect(withCoverage.analysisId).not.toBe(without.analysisId);
    const repeated = await runChangeAnalysis({
      root: dir,
      base,
      head,
      comparison: "direct",
      coverage: { bytes: artifact },
    });
    expect(repeated.analysisId).toBe(withCoverage.analysisId);
    expect(repeated.coverage).toEqual(withCoverage.coverage);
    // The truncating recommendation cap is content-affecting (R4): hashed.
    const capped = await runChangeAnalysis({
      root: dir,
      base,
      head,
      comparison: "direct",
      coverage: { bytes: artifact },
      testIntelligenceOptions: { maxRecommendationsPerFinding: 1 },
    });
    expect(capped.analysisId).not.toBe(withCoverage.analysisId);
  });
});
