import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  mapChangedSymbols,
  type AnalysisArtifacts,
  type FileChange,
  type RawPath,
  type SymbolNode,
} from "@changeimpact/engine";
import type { FileNode } from "@changeimpact/core";

/**
 * ADR-026 mapping coverage: pairing phases (hash → ordinal hint), certainty
 * caps, ambiguity gaps, hunk-to-symbol mapping, and classifications.
 * Artifacts are synthetic Phase 1 shapes; no analyzer internals are mocked.
 */

function rp(display: string): RawPath {
  return {
    display,
    rawBase64: Buffer.from(display, "utf8").toString("base64"),
    rawDigest: createHash("sha256").update(display, "utf8").digest("hex"),
  };
}

let seq = 0;
function sym(overrides: Partial<SymbolNode> = {}): SymbolNode {
  seq += 1;
  return {
    id: `s${seq}`,
    fileId: "f1",
    path: "a.txt",
    name: "foo",
    qualifiedName: "foo",
    kind: "function",
    exported: true,
    defaultExport: false,
    startLine: 1,
    startColumn: 1,
    endLine: 3,
    endColumn: 2,
    startOffset: (seq - 1) * 100,
    endOffset: (seq - 1) * 100 + 30,
    signatureHash: "sig",
    bodyHash: "body",
    ...overrides,
  };
}

function artifacts(
  files: FileNode[],
  symbols: SymbolNode[],
): AnalysisArtifacts {
  return {
    files,
    symbols,
    edges: [],
    gaps: [],
    stats: {
      fileCount: files.length,
      symbolCount: symbols.length,
      edgeCount: 0,
      fileEdgeCount: 0,
      symbolEdgeCount: 0,
      externalImports: 0,
      unresolvedImports: 0,
    },
    analyzerVersion: "test",
  };
}

function fileNode(id: string, path: string): FileNode {
  return {
    id,
    path,
    language: "typescript",
    contentHash: "c".repeat(64),
    loc: 10,
    isTest: false,
  };
}

function change(overrides: Partial<FileChange> = {}): FileChange {
  const path = rp("a.txt");
  return {
    id: "fc1",
    kind: "modified",
    oldPath: path,
    newPath: path,
    oldOid: "a".repeat(40),
    newOid: "b".repeat(40),
    oldMode: "file",
    newMode: "file",
    modeChanged: false,
    binary: false,
    hunks: [{ id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
    gaps: [],
    ...overrides,
  };
}

const f1 = fileNode("f1", "a.txt");

function mapWith(
  baseSymbols: SymbolNode[],
  headSymbols: SymbolNode[],
  file: FileChange,
  options?: Parameters<typeof mapChangedSymbols>[3],
) {
  const files = [f1];
  return mapChangedSymbols(
    artifacts(files, baseSymbols),
    artifacts([fileNode("f1", file.newPath?.display ?? "a.txt")], headSymbols),
    {
      id: "cs1",
      baseSnapshotId: "b".repeat(64),
      headSnapshotId: "h".repeat(64),
      comparison: "direct",
      files: [file],
      stats: {
        added: 0, deleted: 0, modified: 0, renamed: 0, copied: 0,
        typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 1, binary: 0,
        hunks: file.hunks.length, unmappedLineRanges: 0,
      },
      gaps: [],
    },
    options,
  );
}

describe("same-path pairing and classification", () => {
  it("body change with stable signature → body-changed, confirmed via signature", () => {
    const { symbolChanges, gaps } = mapWith(
      [sym({ id: "b1", signatureHash: "sig", bodyHash: "body-old" })],
      [sym({ id: "h1", signatureHash: "sig", bodyHash: "body-new" })],
      change(),
    );
    expect(symbolChanges).toHaveLength(1);
    expect(symbolChanges[0]).toMatchObject({
      kind: "body-changed",
      certainty: "confirmed",
      confidenceBasis: "signature-hash",
      oldSymbolId: "b1",
      newSymbolId: "h1",
    });
    expect(gaps).toEqual([]);
  });

  it("signature change with stable body → signature-changed, confirmed via body", () => {
    const { symbolChanges } = mapWith(
      [sym({ id: "b1", signatureHash: "sig-old", bodyHash: "body" })],
      [sym({ id: "h1", signatureHash: "sig-new", bodyHash: "body" })],
      change(),
    );
    expect(symbolChanges[0]).toMatchObject({
      kind: "signature-changed",
      certainty: "confirmed",
      confidenceBasis: "body-hash",
    });
  });

  it("both hashes differ (1v1) → probable same-name-kind-only + unstable gap", () => {
    const { symbolChanges, gaps } = mapWith(
      [sym({ id: "b1", signatureHash: "sig-a", bodyHash: "body-a" })],
      [sym({ id: "h1", signatureHash: "sig-b", bodyHash: "body-b" })],
      change(),
    );
    expect(symbolChanges[0]).toMatchObject({
      kind: "signature-changed",
      certainty: "probable",
      confidenceBasis: "same-name-kind-only",
    });
    expect(gaps).toEqual([
      expect.objectContaining({ code: "unstable-symbol-match", count: 1 }),
    ]);
  });

  it("export-only change → export-changed", () => {
    const { symbolChanges } = mapWith(
      [sym({ id: "b1", exported: false })],
      [sym({ id: "h1", exported: true })],
      change(),
    );
    expect(symbolChanges[0]?.kind).toBe("export-changed");
  });

  it("comment-only only when contents prove raw text differs under equal hashes", () => {
    const base = [sym({ id: "b1", startOffset: 0, endOffset: 26 })];
    const head = [sym({ id: "h1", startOffset: 0, endOffset: 28 })];
    const withoutContents = mapWith(base, head, change());
    expect(withoutContents.symbolChanges).toEqual([]);
    const withContents = mapWith(base, head, change(), {
      baseContents: new Map([["a.txt", "function foo() { /* a */ }"]]),
      headContents: new Map([["a.txt", "function foo() { /* b */ }  "]]),
    });
    expect(withContents.symbolChanges).toHaveLength(1);
    expect(withContents.symbolChanges[0]?.kind).toBe("comment-only");
  });

  it("symbol addition and deletion from one-sided hunk matches", () => {
    const added = mapWith(
      [],
      [sym({ id: "h-new", qualifiedName: "addedFn", name: "addedFn" })],
      change(),
    );
    expect(added.symbolChanges).toEqual([
      expect.objectContaining({ kind: "symbol-added", newSymbolId: "h-new" }),
    ]);
    const deleted = mapWith(
      [sym({ id: "b-gone", qualifiedName: "goneFn", name: "goneFn" })],
      [],
      change(),
    );
    expect(deleted.symbolChanges).toEqual([
      expect.objectContaining({ kind: "symbol-deleted", oldSymbolId: "b-gone" }),
    ]);
  });

  it("hash pairing wins over ordinal position for swapped overloads", () => {
    // Base order by offset: A(sigA), B(sigB). Head order swaps bodies under
    // the same signatures — pairing must follow signatureHash, not position.
    const baseSyms = [
      sym({ id: "bA", signatureHash: "sigA", bodyHash: "body1", startOffset: 0, endOffset: 30 }),
      sym({ id: "bB", signatureHash: "sigB", bodyHash: "body2", startOffset: 100, endOffset: 130, startLine: 10, endLine: 12 }),
    ];
    const headSyms = [
      sym({ id: "hB", signatureHash: "sigB", bodyHash: "body1x", startOffset: 0, endOffset: 30 }),
      sym({ id: "hA", signatureHash: "sigA", bodyHash: "body2x", startOffset: 100, endOffset: 130, startLine: 10, endLine: 12 }),
    ];
    const file = change({
      hunks: [
        { id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { id: "h2", oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 },
      ],
    });
    const { symbolChanges, gaps } = mapWith(baseSyms, headSyms, file);
    const byOld = new Map(symbolChanges.map((s) => [s.oldSymbolId, s]));
    expect(byOld.get("bA")).toMatchObject({ newSymbolId: "hA", kind: "body-changed", certainty: "confirmed" });
    expect(byOld.get("bB")).toMatchObject({ newSymbolId: "hB", kind: "body-changed", certainty: "confirmed" });
    expect(gaps).toEqual([]);
  });

  it("ordinal insertion does not steal a hash-matched identity", () => {
    const baseSyms = [sym({ id: "b1", signatureHash: "sigOrig", bodyHash: "body1" })];
    const headSyms = [
      sym({ id: "hNew", signatureHash: "sigNew", bodyHash: "bodyNew", startOffset: 0, endOffset: 30 }),
      sym({ id: "hOrig", signatureHash: "sigOrig", bodyHash: "body1x", startOffset: 100, endOffset: 130, startLine: 10, endLine: 12 }),
    ];
    const file = change({
      hunks: [
        { id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { id: "h2", oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 },
      ],
    });
    const { symbolChanges, gaps } = mapWith(baseSyms, headSyms, file);
    const changed = symbolChanges.find((s) => s.oldSymbolId === "b1");
    expect(changed).toMatchObject({ newSymbolId: "hOrig", certainty: "confirmed" });
    expect(symbolChanges.some((s) => s.kind === "symbol-added" && s.newSymbolId === "hNew")).toBe(true);
    expect(gaps).toEqual([]);
  });

  it("ordinal-only multi-candidate pairs are inferred with ambiguous gaps", () => {
    const baseSyms = [
      sym({ id: "b1", signatureHash: "s1", bodyHash: "x1", startOffset: 0, endOffset: 30 }),
      sym({ id: "b2", signatureHash: "s2", bodyHash: "x2", startOffset: 100, endOffset: 130, startLine: 10, endLine: 12 }),
    ];
    const headSyms = [
      sym({ id: "h1", signatureHash: "s3", bodyHash: "x3", startOffset: 0, endOffset: 30 }),
      sym({ id: "h2", signatureHash: "s4", bodyHash: "x4", startOffset: 100, endOffset: 130, startLine: 10, endLine: 12 }),
    ];
    const file = change({
      hunks: [
        { id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { id: "h2", oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 },
      ],
    });
    const { symbolChanges, gaps } = mapWith(baseSyms, headSyms, file);
    expect(symbolChanges).toHaveLength(2);
    expect(symbolChanges.every((s) => s.certainty === "inferred")).toBe(true);
    expect(gaps.filter((g) => g.code === "ambiguous-symbol-match")).toHaveLength(2);
  });

  it("duplicate identical signatures pair by ordinal without ambiguity gaps", () => {
    const mk = (id: string, offset: number, line: number, bodyHash: string) =>
      sym({ id, startOffset: offset, endOffset: offset + 30, startLine: line, endLine: line + 2, bodyHash });
    const baseSyms = [mk("b1", 0, 1, "body1"), mk("b2", 100, 10, "body2")];
    const headSyms = [mk("h1", 0, 1, "body1x"), mk("h2", 100, 10, "body2x")];
    const file = change({
      hunks: [
        { id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { id: "h2", oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 },
      ],
    });
    const { symbolChanges, gaps } = mapWith(baseSyms, headSyms, file);
    expect(symbolChanges).toHaveLength(2);
    expect(symbolChanges.every((s) => s.certainty === "confirmed")).toBe(true);
    expect(gaps).toEqual([]);
  });
});

describe("rename and copy associations", () => {
  const renameFile = change({
    kind: "renamed",
    oldPath: rp("old.txt"),
    newPath: rp("new.txt"),
    hunks: [{ id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }],
  });

  it("caps rename hash matches at probable", () => {
    const base = artifacts(
      [fileNode("f1", "old.txt")],
      [sym({ id: "b1", path: "old.txt", signatureHash: "sig", bodyHash: "old" })],
    );
    const head = artifacts(
      [fileNode("f1", "new.txt")],
      [sym({ id: "h1", path: "new.txt", signatureHash: "sig", bodyHash: "new" })],
    );
    const { symbolChanges } = mapChangedSymbols(base, head, {
      id: "cs1", baseSnapshotId: "b".repeat(64), headSnapshotId: "h".repeat(64),
      comparison: "direct", files: [renameFile],
      stats: { added: 0, deleted: 0, modified: 0, renamed: 1, copied: 0, typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 1, binary: 0, hunks: 1, unmappedLineRanges: 0 },
      gaps: [],
    });
    expect(symbolChanges[0]).toMatchObject({ kind: "body-changed", certainty: "probable" });
  });

  it("rename with both hashes changed is inferred + unstable gap", () => {
    const base = artifacts(
      [fileNode("f1", "old.txt")],
      [sym({ id: "b1", path: "old.txt", signatureHash: "s1", bodyHash: "b1h" })],
    );
    const head = artifacts(
      [fileNode("f1", "new.txt")],
      [sym({ id: "h1", path: "new.txt", signatureHash: "s2", bodyHash: "b2h" })],
    );
    const { symbolChanges, gaps } = mapChangedSymbols(base, head, {
      id: "cs1", baseSnapshotId: "b".repeat(64), headSnapshotId: "h".repeat(64),
      comparison: "direct", files: [renameFile],
      stats: { added: 0, deleted: 0, modified: 0, renamed: 1, copied: 0, typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 1, binary: 0, hunks: 1, unmappedLineRanges: 0 },
      gaps: [],
    });
    expect(symbolChanges[0]?.certainty).toBe("inferred");
    expect(gaps.some((g) => g.code === "unstable-symbol-match")).toBe(true);
  });

  it("copied symbols are additions at the destination with copySource preserved by assembly", () => {
    const copyFile = change({
      kind: "copied",
      oldPath: rp("src.txt"),
      newPath: rp("dst.txt"),
      copySource: rp("src.txt"),
    });
    const base = artifacts(
      [fileNode("f1", "src.txt")],
      [sym({ id: "b1", path: "src.txt" })],
    );
    const head = artifacts(
      [fileNode("f1", "src.txt"), fileNode("f2", "dst.txt")],
      [
        sym({ id: "hSrc", path: "src.txt" }),
        sym({ id: "hDst", fileId: "f2", path: "dst.txt" }),
      ],
    );
    const { symbolChanges } = mapChangedSymbols(base, head, {
      id: "cs1", baseSnapshotId: "b".repeat(64), headSnapshotId: "h".repeat(64),
      comparison: "direct", files: [copyFile],
      stats: { added: 0, deleted: 0, modified: 0, renamed: 0, copied: 1, typeChanged: 0, modeOnly: 0, unsupported: 0, fed: 1, binary: 0, hunks: 1, unmappedLineRanges: 0 },
      gaps: [],
    });
    expect(symbolChanges).toEqual([
      expect.objectContaining({ kind: "symbol-added", newSymbolId: "hDst" }),
    ]);
  });
});

describe("hunk mapping edges", () => {
  it("mode-only files produce no symbol changes", () => {
    const { symbolChanges } = mapWith(
      [sym({ id: "b1" })],
      [sym({ id: "h1", bodyHash: "changed" })],
      change({ kind: "mode-only", hunks: [] }),
    );
    expect(symbolChanges).toEqual([]);
  });

  it("zero-line insertion hunk maps via the insertion-point rule", () => {
    const { symbolChanges } = mapWith(
      [sym({ id: "b1", signatureHash: "sig", bodyHash: "old", startLine: 1, endLine: 3 })],
      [sym({ id: "h1", signatureHash: "sig", bodyHash: "new", startLine: 1, endLine: 4, endOffset: 40 })],
      change({ hunks: [{ id: "h1", oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 }] }),
    );
    expect(symbolChanges).toHaveLength(1);
    expect(symbolChanges[0]?.kind).toBe("body-changed");
  });

  it("innermost overlapping symbol wins and others land in capped alsoMatched", () => {
    const outer = sym({
      id: "outer", qualifiedName: "outer", name: "outer",
      startLine: 1, endLine: 20, startOffset: 0, endOffset: 900,
      signatureHash: "sigO", bodyHash: "bodyO",
    });
    const inner = sym({
      id: "inner", qualifiedName: "inner", name: "inner",
      startLine: 5, endLine: 8, startOffset: 400, endOffset: 500,
      signatureHash: "sigI", bodyHash: "bodyI-old",
    });
    const headOuter = sym({
      id: "outer2", qualifiedName: "outer", name: "outer",
      startLine: 1, endLine: 20, startOffset: 0, endOffset: 900,
      signatureHash: "sigO", bodyHash: "bodyO",
    });
    const headInner = sym({
      id: "inner2", qualifiedName: "inner", name: "inner",
      startLine: 5, endLine: 8, startOffset: 400, endOffset: 500,
      signatureHash: "sigI", bodyHash: "bodyI-new",
    });
    const file = change({
      hunks: [{ id: "h1", oldStart: 5, oldLines: 2, newStart: 5, newLines: 2 }],
    });
    const { symbolChanges } = mapWith([outer, inner], [headOuter, headInner], file);
    expect(symbolChanges).toHaveLength(1);
    expect(symbolChanges[0]).toMatchObject({ kind: "body-changed", oldSymbolId: "inner" });
    expect(symbolChanges[0]?.alsoMatched).toEqual(expect.arrayContaining(["outer", "outer2"]));
  });

  it("respects maxSymbolMatchesPerHunk", () => {
    const baseSyms = [
      sym({ id: "o", qualifiedName: "o", name: "o", startLine: 1, endLine: 20, startOffset: 0, endOffset: 900 }),
      sym({ id: "i", qualifiedName: "i", name: "i", startLine: 5, endLine: 8, startOffset: 400, endOffset: 500 }),
    ];
    const headSyms = [
      sym({ id: "o2", qualifiedName: "o", name: "o", startLine: 1, endLine: 20, startOffset: 0, endOffset: 900 }),
      sym({ id: "i2", qualifiedName: "i", name: "i", startLine: 5, endLine: 8, startOffset: 400, endOffset: 500, bodyHash: "changed" }),
    ];
    const { symbolChanges } = mapWith(
      baseSyms,
      headSyms,
      change({ hunks: [{ id: "h1", oldStart: 5, oldLines: 2, newStart: 5, newLines: 2 }] }),
      { maxSymbolMatchesPerHunk: 1 },
    );
    expect(symbolChanges).toHaveLength(1);
    expect(symbolChanges[0]?.alsoMatched).toBeUndefined();
  });

  it("emits file-level + unmapped-line-range gap when no symbol matches", () => {
    const { symbolChanges, gaps } = mapWith(
      [sym({ id: "b1", startLine: 50, endLine: 52 })],
      [sym({ id: "h1", startLine: 50, endLine: 52 })],
      change({ hunks: [{ id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }] }),
    );
    expect(symbolChanges).toEqual([
      expect.objectContaining({ kind: "file-level", hunkId: "h1" }),
    ]);
    expect(gaps).toEqual([
      expect.objectContaining({ code: "unmapped-line-range", count: 1 }),
    ]);
  });

  it("is deterministic across repeated mapping", () => {
    const base = [sym({ id: "b1", bodyHash: "old" })];
    const head = [sym({ id: "h1", bodyHash: "new" })];
    const first = mapWith(base, head, change());
    const second = mapWith(base, head, change());
    expect(second).toEqual(first);
  });
});
