"use client";

import { useMemo } from "react";
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import type { GraphEdge, GraphNode } from "@changeimpact/core/api";
import { layoutEdges, layoutNodes } from "@/lib/graph-layout";
import "@xyflow/react/dist/style.css";

/**
 * Interactive React Flow view of the bounded server projection.
 * Presentation only: nodes/edges come pre-validated from the API; the
 * accessible textual alternative (same data) renders server-side.
 */
export function GraphExplorer({
  nodes,
  edges,
  onSelectFinding,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  onSelectFinding?: (findingId: string) => void;
}) {
  const flowNodes: Node[] = useMemo(
    () =>
      layoutNodes(nodes).map((node) => ({
        id: node.id,
        position: node.position,
        data: { label: `${node.kind}: ${node.label}` },
      })),
    [nodes],
  );
  const flowEdges: Edge[] = useMemo(
    () =>
      layoutEdges(edges).map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
      })),
    [edges],
  );
  const findingByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of layoutNodes(nodes)) {
      if (node.findingId !== null) map.set(node.id, node.findingId);
    }
    return map;
  }, [nodes]);

  return (
    <div
      className="h-[480px] w-full overflow-hidden rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
      aria-label="Finding and evidence graph"
    >
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        fitView
        nodesDraggable={false}
        elementsSelectable={onSelectFinding !== undefined}
        onNodeClick={(_event, node) => {
          const findingId = findingByNodeId.get(node.id);
          if (findingId !== undefined) onSelectFinding?.(findingId);
        }}
        aria-label="Graph canvas. A textual node and edge list follows below."
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
