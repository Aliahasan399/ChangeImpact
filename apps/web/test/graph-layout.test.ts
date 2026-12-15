import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "@changeimpact/core/api";
import { layoutEdges, layoutNodes } from "../src/lib/graph-layout.js";

const nodes: GraphNode[] = [
  {
    id: "finding:f1",
    kind: "finding",
    label: "src/a.ts",
    data: { findingId: "f1", riskBand: "high" },
  },
  { id: "evidence:e1", kind: "evidence", label: "src/a.ts" },
  { id: "file:src/a.ts", kind: "file", label: "src/a.ts" },
  { id: "evidence:e2", kind: "evidence", label: "src/b.ts" },
];

const edges: GraphEdge[] = [
  { id: "finding:f1->evidence:e1#evidence-ref", from: "finding:f1", to: "evidence:e1", kind: "evidence-ref" },
];

describe("layoutNodes", () => {
  it("layers by kind deterministically and extracts findingId", () => {
    const laid = layoutNodes(nodes);
    const byId = new Map(laid.map((n) => [n.id, n]));
    expect(byId.get("finding:f1")?.position.x).toBe(0);
    expect(byId.get("evidence:e1")?.position.x).toBe(560);
    expect(byId.get("evidence:e2")?.position.y).toBeGreaterThan(
      byId.get("evidence:e1")?.position.y ?? 0,
    );
    expect(byId.get("file:src/a.ts")?.position.x).toBe(840);
    expect(byId.get("finding:f1")?.findingId).toBe("f1");
    expect(byId.get("evidence:e1")?.findingId).toBeNull();
  });
});

describe("layoutEdges", () => {
  it("maps from/to/kind faithfully", () => {
    expect(layoutEdges(edges)).toEqual([
      {
        id: "finding:f1->evidence:e1#evidence-ref",
        source: "finding:f1",
        target: "evidence:e1",
        label: "evidence-ref",
      },
    ]);
  });
});
