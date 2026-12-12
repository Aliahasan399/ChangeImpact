import { describe, expect, it } from "vitest";
import {
  collectEntryPointPaths,
  computeImpact,
  selectImpactSeeds,
  traverseImpact,
} from "@changeimpact/engine";
import type {
  AnalysisArtifacts,
  Certainty,
  DependencyEdge,
  FileNode,
  GitChangeSet,
  ScanManifest,
  SymbolChange,
  SymbolNode,
} from "@changeimpact/core";

/**
 * M3-1/M3-2 traversal semantics (§8.2) over synthetic head graphs:
 * shortest → bottleneck → edge-ID-sequence selection, cycle safety,
 * scored/inferred/unknown passes, truncation, classification.
 */

function file(path: string, opts: { isTest?: boolean } = {}): FileNode {
  return {
    id: `file:${path}`,
    path,
    language: "typescript",
    contentHash: "0".repeat(64),
    loc: 1,
    isTest: opts.isTest ?? false,
  };
}

function symbol(
  path: string,
  name: string,
  opts: { exported?: boolean; startOffset?: number } = {},
): SymbolNode {
  return {
    id: `symbol:${path}#${name}@${opts.startOffset ?? 0}:function`,
    fileId: `file:${path}`,
    path,
    name,
    qualifiedName: name,
    kind: "function",
    exported: opts.exported ?? true,
    defaultExport: false,
    startLine: 1,
    startColumn: 1,
    endLine: 3,
    endColumn: 2,
    startOffset: opts.startOffset ?? 0,
    endOffset: 40,
    signatureHash: "a".repeat(64),
    bodyHash: "b".repeat(64),
  };
}

function edge(
  id: string,
  fromId: string,
  toId: string,
  opts: {
    kind?: DependencyEdge["kind"];
    certainty?: Certainty;
    confidence?: number;
    specifier?: string;
    spanStart?: number;
  } = {},
): DependencyEdge {
  const certainty = opts.certainty ?? "confirmed";
  return {
    id,
    fromId,
    toId,
    fromType: fromId.startsWith("symbol:") ? "symbol" : "file",
    toType: toId.startsWith("symbol:") ? "symbol" : "file",
    kind: opts.kind ?? "import",
    certainty,
    confidence: opts.confidence ?? (certainty === "confirmed" ? 0.95 : 0.8),
    resolved: certainty !== "unknown",
    ...(opts.specifier !== undefined ? { specifier: opts.specifier } : {}),
    ...(opts.spanStart !== undefined
      ? { spanStart: opts.spanStart, spanEnd: opts.spanStart + 4 }
      : {}),
  };
}

function artifacts(
  files: FileNode[],
  symbols: SymbolNode[],
  edges: DependencyEdge[],
): AnalysisArtifacts {
  return {
    files,
    symbols,
    edges,
    gaps: [],
    stats: {
      fileCount: files.length,
      symbolCount: symbols.length,
      edgeCount: edges.length,
      fileEdgeCount: 0,
      symbolEdgeCount: 0,
      externalImports: 0,
      unresolvedImports: 0,
    },
    analyzerVersion: "0.1.0",
  };
}

const byTarget = (result: ReturnType<typeof traverseImpact>) =>
  new Map(result.findings.map((f) => [f.targetId, f]));

describe("traverseImpact", () => {
  it("finds direct and transitive dependents with bottleneck confidence", () => {
    const s = file("src/seed.ts");
    const b = file("src/mid.ts");
    const a = file("src/top.ts");
    const graph = artifacts(
      [s, b, a],
      [],
      [
        edge("e1", b.id, s.id, { confidence: 0.9, specifier: "./seed.js", spanStart: 10 }),
        edge("e2", a.id, b.id, { confidence: 0.7 }),
      ],
    );
    const result = traverseImpact(graph, [s.id]);
    const findings = byTarget(result);
    expect(findings.get(b.id)).toMatchObject({
      classification: "direct",
      depth: 1,
      certainty: "confirmed",
      confidence: 0.9,
      evidencePath: ["e1"],
    });
    expect(findings.get(a.id)).toMatchObject({
      classification: "transitive",
      depth: 2,
      confidence: 0.7,
      evidencePath: ["e1", "e2"],
    });
    expect(findings.has(s.id)).toBe(false);
    // Evidence: one record per hop, spans/specifiers preserved, refs aligned.
    expect(result.evidence).toHaveLength(2);
    const top = findings.get(a.id);
    expect(top?.evidenceRefs).toHaveLength(2);
    const hop = result.evidence.find((e) => e.edgeId === "e1");
    expect(hop).toMatchObject({
      kind: "import-specifier",
      filePath: "src/mid.ts",
      specifier: "./seed.js",
      spanStart: 10,
    });
    expect(result.stats).toMatchObject({ seedCount: 1, findingCount: 2, partial: false });
  });

  it("prefers the highest-bottleneck path at equal depth, then lex edge sequence", () => {
    const s = file("s.ts");
    const x = file("x.ts");
    const y = file("y.ts");
    const t = file("t.ts");
    const graph = artifacts(
      [s, x, y, t],
      [],
      [
        edge("ex", x.id, s.id, { confidence: 0.9 }),
        edge("ey", y.id, s.id, { confidence: 0.9 }),
        edge("etx", t.id, x.id, { confidence: 0.4 }),
        edge("ety", t.id, y.id, { confidence: 0.8 }),
      ],
    );
    const target = byTarget(traverseImpact(graph, [s.id])).get(t.id);
    expect(target?.evidencePath).toEqual(["ey", "ety"]);
    expect(target?.confidence).toBe(0.8);

    const tieGraph = artifacts(
      [s, x, y, t],
      [],
      [
        edge("e9", x.id, s.id, { confidence: 0.9 }),
        edge("e8", y.id, s.id, { confidence: 0.9 }),
        edge("e1", t.id, x.id, { confidence: 0.9 }),
        edge("e2", t.id, y.id, { confidence: 0.9 }),
      ],
    );
    const tieTarget = byTarget(traverseImpact(tieGraph, [s.id])).get(t.id);
    // Seed-outward sequences: [e9,e1] via x vs [e8,e2] via y — e8 wins.
    expect(tieTarget?.evidencePath).toEqual(["e8", "e2"]);
  });

  it("is cycle-safe and reports each node once", () => {
    const s = file("s.ts");
    const a = file("a.ts");
    const b = file("b.ts");
    const graph = artifacts(
      [s, a, b],
      [],
      [edge("e-bs", b.id, s.id), edge("e-ab", a.id, b.id), edge("e-ba", b.id, a.id)],
    );
    const result = traverseImpact(graph, [s.id]);
    expect(result.findings.map((f) => f.targetId).sort()).toEqual([a.id, b.id]);
    expect(result.stats.partial).toBe(false);
  });

  it("keeps inferred-only reachability in a labeled separate pass", () => {
    const s = file("s.ts");
    const inferredOnly = file("i.ts");
    const probable = file("p.ts");
    const both = file("both.ts");
    const graph = artifacts(
      [s, inferredOnly, probable, both],
      [],
      [
        edge("ei", inferredOnly.id, s.id, { certainty: "inferred", confidence: 0.5 }),
        edge("ep", probable.id, s.id, { certainty: "probable", confidence: 0.8 }),
        edge("ebi", both.id, inferredOnly.id, { certainty: "inferred", confidence: 0.5 }),
        edge("ebp", both.id, probable.id, { certainty: "probable", confidence: 0.8 }),
      ],
    );
    const findings = byTarget(traverseImpact(graph, [s.id]));
    expect(findings.get(inferredOnly.id)).toMatchObject({
      certainty: "inferred",
      classification: "direct",
      confidence: 0.5,
    });
    // Reachable via probable at depth 2: scored pass wins over inferred depth 2.
    expect(findings.get(both.id)).toMatchObject({
      certainty: "probable",
      classification: "transitive",
    });
    expect(findings.get(probable.id)?.certainty).toBe("probable");
  });

  it("lists unknown-only reachability unscored with an unknown-edge gap", () => {
    const s = file("s.ts");
    const u = file("u.ts");
    const scored = file("k.ts");
    const graph = artifacts(
      [s, u, scored],
      [],
      [
        edge("eu", u.id, s.id, { certainty: "unknown", confidence: 0 }),
        edge("ek", scored.id, s.id),
        edge("eku", scored.id, u.id, { certainty: "unknown", confidence: 0 }),
      ],
    );
    const result = traverseImpact(graph, [s.id]);
    const findings = byTarget(result);
    expect(findings.get(u.id)).toMatchObject({
      classification: "unknown",
      certainty: "unknown",
      confidence: 0,
      depth: 1,
    });
    expect(findings.get(scored.id)?.classification).toBe("direct");
    // Only `eu` is encountered from scored-visited nodes (the seed);
    // `eku` starts at the scored node but points into the unknown pass.
    expect(result.gaps).toEqual([
      expect.objectContaining({ code: "unknown-edge", count: 1 }),
    ]);
  });

  it("truncates at maxDepth and maxTraversalNodes with partial gaps", () => {
    const s = file("s.ts");
    const a = file("a.ts");
    const b = file("b.ts");
    const c = file("c.ts");
    const chain = artifacts(
      [s, a, b, c],
      [],
      [edge("e1", a.id, s.id), edge("e2", b.id, a.id), edge("e3", c.id, b.id)],
    );
    const depthLimited = traverseImpact(chain, [s.id], { maxDepth: 2 });
    expect(depthLimited.findings.map((f) => f.targetId).sort()).toEqual([a.id, b.id]);
    expect(depthLimited.stats.partial).toBe(true);
    expect(depthLimited.gaps).toEqual([
      expect.objectContaining({ code: "traversal-truncated", detail: "max-depth" }),
    ]);

    const wide = artifacts(
      [s, a, b, c],
      [],
      [edge("e1", a.id, s.id), edge("e2", b.id, s.id), edge("e3", c.id, s.id)],
    );
    const nodeLimited = traverseImpact(wide, [s.id], { maxTraversalNodes: 2 });
    expect(nodeLimited.findings).toHaveLength(1);
    expect(nodeLimited.findings[0]?.targetId).toBe(a.id);
    expect(nodeLimited.stats.partial).toBe(true);
    expect(nodeLimited.gaps).toEqual([
      expect.objectContaining({ code: "traversal-truncated", detail: "max-traversal-nodes" }),
    ]);
  });

  it("classifies test-only and public-surface targets", () => {
    const s = file("src/seed.ts");
    const testFile = file("src/seed.test.ts", { isTest: true });
    const entry = file("src/index.ts");
    const entrySymbol = symbol("src/index.ts", "entryFn", { exported: true });
    const internalSymbol = symbol("src/index.ts", "internalFn", { exported: false });
    const graph = artifacts(
      [s, testFile, entry],
      [entrySymbol, internalSymbol],
      [
        edge("et", testFile.id, s.id),
        edge("ee", entry.id, s.id),
        edge("es1", entrySymbol.id, s.id),
        edge("es2", internalSymbol.id, s.id),
      ],
    );
    const result = traverseImpact(graph, [s.id], {
      entryPointPaths: ["src/index.ts"],
    });
    const findings = byTarget(result);
    expect(findings.get(testFile.id)?.classification).toBe("test-only");
    expect(findings.get(entry.id)?.classification).toBe("public-surface");
    expect(findings.get(entrySymbol.id)?.classification).toBe("public-surface");
    expect(findings.get(internalSymbol.id)?.classification).toBe("direct");
  });

  it("never replaces seeds with paths and is order-independent", () => {
    const a = file("a.ts");
    const b = file("b.ts");
    const c = file("c.ts");
    const edges = [edge("e1", a.id, b.id), edge("e2", c.id, a.id), edge("e3", b.id, c.id)];
    const graph = artifacts([a, b, c], [], edges);
    const forward = traverseImpact(graph, [a.id, b.id]);
    expect(forward.findings.map((f) => f.targetId)).toEqual([c.id]);

    const shuffled = artifacts(
      [c, b, a],
      [],
      [...edges].reverse(),
    );
    expect(traverseImpact(shuffled, [b.id, a.id])).toEqual(forward);
  });

  it("validates traversal bounds", () => {
    const graph = artifacts([file("a.ts")], [], []);
    expect(() => traverseImpact(graph, [], { maxDepth: -1 })).toThrow(
      expect.objectContaining({ code: "E_USAGE" }),
    );
    expect(() => traverseImpact(graph, [], { maxTraversalNodes: 0 })).toThrow(
      expect.objectContaining({ code: "E_USAGE" }),
    );
  });
});

describe("seed selection and entry points", () => {
  it("seeds changed head symbols and files, excluding mode-only/deleted/missing", () => {
    const head = artifacts(
      [file("src/a.ts"), file("src/b.ts")],
      [symbol("src/a.ts", "fn")],
      [],
    );
    const sym = head.symbols[0] as SymbolNode;
    const changeSet = {
      id: "cs",
      baseSnapshotId: "b",
      headSnapshotId: "h",
      comparison: "direct",
      files: [
        { id: "f1", kind: "modified", newPath: { display: "src/a.ts", rawBase64: "", rawDigest: "" }, modeChanged: false, binary: false, hunks: [], gaps: [] },
        { id: "f2", kind: "mode-only", newPath: { display: "src/b.ts", rawBase64: "", rawDigest: "" }, modeChanged: true, binary: false, hunks: [], gaps: [] },
        { id: "f3", kind: "deleted", oldPath: { display: "src/gone.ts", rawBase64: "", rawDigest: "" }, modeChanged: false, binary: false, hunks: [], gaps: [] },
      ],
      stats: { added: 0, deleted: 1, modified: 1, renamed: 0, copied: 0, typeChanged: 0, modeOnly: 1, unsupported: 0, fed: 1, binary: 0, hunks: 0, unmappedLineRanges: 0 },
      gaps: [],
    } as unknown as GitChangeSet;
    const symbolChanges = [
      { newSymbolId: sym.id },
      { newSymbolId: "symbol:missing" },
      {},
    ] as unknown as SymbolChange[];
    expect(selectImpactSeeds(head, changeSet, symbolChanges)).toEqual([
      "file:src/a.ts",
      sym.id,
    ]);
    const result = computeImpact(head, changeSet, symbolChanges);
    expect(result.stats.seedCount).toBe(2);
  });

  it("collects package entry points from main/exports fields", () => {
    const manifest = {
      root: "/",
      files: [
        { path: "package.json", content: JSON.stringify({ main: "dist/main.js", exports: { ".": "./src/index.ts", "./util": { types: "./src/util.d.ts" } } }) },
        { path: "src/index.ts", content: "" },
        { path: "src/util.d.ts", content: "" },
        { path: "dist/main.js", content: "" },
        { path: "packages/p/package.json", content: JSON.stringify({ exports: "./lib/entry" }) },
        { path: "packages/p/lib/entry.tsx", content: "" },
      ],
      gaps: [],
      scannerVersion: "0.1.0",
    } as unknown as ScanManifest;
    expect([...collectEntryPointPaths(manifest)].sort()).toEqual([
      "dist/main.js",
      "packages/p/lib/entry.tsx",
      "src/index.ts",
      "src/util.d.ts",
    ]);
  });
});
