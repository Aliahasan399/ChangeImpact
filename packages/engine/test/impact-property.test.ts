import { describe, expect, it } from "vitest";
import {
  buildReverseIndex,
  traverseImpact,
} from "@changeimpact/engine";
import type {
  AnalysisArtifacts,
  Certainty,
  DependencyEdge,
  FileNode,
} from "@changeimpact/core";

/**
 * Phase 3 property tests (M3-4): reverse/forward mirror, cycle
 * termination with unique findings, single primary path persistence, and
 * a brute-force oracle over all simple paths confirming §8.2 selection
 * (shortest → highest bottleneck → lexicographically smallest sequence).
 * Randomness is a seeded PRNG — fully deterministic.
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fileNode(path: string): FileNode {
  return {
    id: `file:${path}`,
    path,
    language: "typescript",
    contentHash: "0".repeat(64),
    loc: 1,
    isTest: false,
  };
}

function artifacts(files: FileNode[], edges: DependencyEdge[]): AnalysisArtifacts {
  return {
    files,
    symbols: [],
    edges,
    gaps: [],
    stats: {
      fileCount: files.length,
      symbolCount: 0,
      edgeCount: edges.length,
      fileEdgeCount: edges.length,
      symbolEdgeCount: 0,
      externalImports: 0,
      unresolvedImports: 0,
    },
    analyzerVersion: "0.1.0",
  };
}

interface RandomGraph {
  readonly files: FileNode[];
  readonly edges: DependencyEdge[];
  readonly seedId: string;
}

function randomGraph(seed: number, nodeCount = 6): RandomGraph {
  const rand = mulberry32(seed);
  const files = Array.from({ length: nodeCount }, (_, i) => fileNode(`src/n${i}.ts`));
  const edges: DependencyEdge[] = [];
  let counter = 0;
  for (const from of files) {
    for (const to of files) {
      if (from.id === to.id) continue;
      if (rand() < 0.3) {
        const certainty: Certainty = rand() < 0.75 ? "confirmed" : "probable";
        edges.push({
          id: `e${counter++}`,
          fromId: from.id,
          toId: to.id,
          fromType: "file",
          toType: "file",
          kind: "import",
          certainty,
          confidence: Math.round((0.5 + rand() * 0.5) * 100) / 100,
          resolved: true,
        });
      }
    }
  }
  return { files, edges, seedId: files[0]!.id };
}

/** Brute-force best scored path (seed-outward) per node over simple paths. */
function oracleBest(graph: RandomGraph): Map<string, { depth: number; bottleneck: number; path: string[] }> {
  const scored = graph.edges.filter((e) => e.certainty === "confirmed" || e.certainty === "probable");
  const outgoing = new Map<string, DependencyEdge[]>();
  for (const e of scored) {
    const list = outgoing.get(e.toId) ?? [];
    list.push(e);
    outgoing.set(e.toId, list);
  }
  const best = new Map<string, { depth: number; bottleneck: number; path: string[] }>();
  const visit = (node: string, path: string[], bottleneck: number, seen: Set<string>) => {
    for (const edge of outgoing.get(node) ?? []) {
      const next = edge.fromId;
      if (seen.has(next)) continue;
      const candidatePath = [...path, edge.id];
      const candidateBottleneck = Math.min(bottleneck, edge.confidence);
      const existing = best.get(next);
      const better =
        existing === undefined ||
        candidatePath.length < existing.depth ||
        (candidatePath.length === existing.depth &&
          (candidateBottleneck > existing.bottleneck ||
            (candidateBottleneck === existing.bottleneck &&
              candidatePath.join("\u0001") < existing.path.join("\u0001"))));
      if (better) {
        best.set(next, {
          depth: candidatePath.length,
          bottleneck: candidateBottleneck,
          path: candidatePath,
        });
      }
      visit(next, candidatePath, candidateBottleneck, new Set([...seen, next]));
    }
  };
  visit(graph.seedId, [], 1.0, new Set([graph.seedId]));
  return best;
}

describe("impact traversal properties", () => {
  it("reverse index mirrors forward edges exactly", () => {
    for (const seed of [1, 2, 3]) {
      const graph = randomGraph(seed);
      const index = buildReverseIndex(artifacts(graph.files, graph.edges));
      const mirrored = new Set<string>();
      for (const [toId, edges] of index) {
        for (const edge of edges) {
          expect(edge.toId).toBe(toId);
          mirrored.add(edge.id);
        }
      }
      expect(mirrored).toEqual(new Set(graph.edges.map((e) => e.id)));
    }
  });

  it("terminates on cyclic graphs with unique findings", () => {
    for (const seed of [4, 5, 6, 7]) {
      const graph = randomGraph(seed, 8);
      const result = traverseImpact(artifacts(graph.files, graph.edges), [graph.seedId], {
        maxDepth: 64,
      });
      const targetIds = result.findings.map((f) => f.targetId);
      expect(new Set(targetIds).size).toBe(targetIds.length);
      expect(result.findings.some((f) => f.targetId === graph.seedId)).toBe(false);
    }
  });

  it("persists exactly one chained primary path per finding", () => {
    const graph = randomGraph(11, 7);
    const result = traverseImpact(artifacts(graph.files, graph.edges), [graph.seedId]);
    const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
    for (const finding of result.findings) {
      expect(finding.evidencePath).toHaveLength(finding.depth);
      expect(finding.evidenceRefs).toHaveLength(finding.depth);
      // Seed-outward chain: first hop consumes the seed, each next hop
      // consumes the previous hop's dependent.
      let expectedConsumer = finding.seedId;
      for (const edgeId of finding.evidencePath) {
        const edge = edgeById.get(edgeId) as DependencyEdge;
        expect(edge.toId).toBe(expectedConsumer);
        expectedConsumer = edge.fromId;
      }
      expect(expectedConsumer).toBe(finding.targetId);
    }
  });

  it("matches the brute-force oracle (shortest, bottleneck, lex)", () => {
    for (const seed of [21, 22, 23, 24, 25]) {
      const graph = randomGraph(seed);
      const result = traverseImpact(artifacts(graph.files, graph.edges), [graph.seedId], {
        maxDepth: 64,
      });
      const oracle = oracleBest(graph);
      const scoredFindings = new Map(
        result.findings
          .filter((f) => f.certainty === "confirmed" || f.certainty === "probable")
          .map((f) => [f.targetId, f]),
      );
      expect(new Set(scoredFindings.keys())).toEqual(new Set(oracle.keys()));
      for (const [targetId, expected] of oracle) {
        const finding = scoredFindings.get(targetId);
        expect(finding?.depth).toBe(expected.depth);
        expect(finding?.confidence).toBe(expected.bottleneck);
        expect(finding?.evidencePath).toEqual(expected.path);
      }
    }
  });
});
