import type { GraphEdge, GraphNode } from "@changeimpact/core/api";

/**
 * Deterministic layered layout for the bounded projection: one column per
 * node kind (finding → evidence → file, seed/target alongside), order
 * within a column follows the API's BFS order.
 */
const COLUMN: Record<GraphNode["kind"], number> = {
  finding: 0,
  seed: 1,
  target: 1,
  evidence: 2,
  file: 3,
};

export interface FlowNode {
  id: string;
  kind: GraphNode["kind"];
  label: string;
  position: { x: number; y: number };
  findingId: string | null;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

function findingIdOf(node: GraphNode): string | null {
  const value = node.data?.["findingId"];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function layoutNodes(nodes: readonly GraphNode[]): FlowNode[] {
  const counters = new Map<number, number>();
  return nodes.map((node) => {
    const column = COLUMN[node.kind];
    const row = counters.get(column) ?? 0;
    counters.set(column, row + 1);
    return {
      id: node.id,
      kind: node.kind,
      label: node.label,
      position: { x: column * 280, y: row * 96 },
      findingId: findingIdOf(node),
    };
  });
}

export function layoutEdges(edges: readonly GraphEdge[]): FlowEdge[] {
  return edges.map((edge) => ({
    id: edge.id,
    source: edge.from,
    target: edge.to,
    label: edge.kind,
  }));
}
