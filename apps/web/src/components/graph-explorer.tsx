"use client";

import { useMemo } from "react";
import { useRouter } from "next/navigation";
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
 * Presentation only: nodes/edges come pre-validated from the API; clicking
 * a finding node navigates to its detail page. The accessible textual
 * alternative (same data) renders server-side below.
 */
export function GraphExplorer({
  nodes,
  edges,
  runId,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  runId: string;
}) {
  const router = useRouter();
  const laidOut = useMemo(() => layoutNodes(nodes), [nodes]);
  const flowNodes: Node[] = useMemo(
    () =>
      laidOut.map((node) => ({
        id: node.id,
        position: node.position,
        data: { label: `${node.kind}: ${node.label}` },
      })),
    [laidOut],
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
    for (const node of laidOut) {
      if (node.findingId !== null) map.set(node.id, node.findingId);
    }
    return map;
  }, [laidOut]);

  return (
    <div
      role="region"
      aria-label="Finding and evidence graph"
      className="h-[480px] w-full overflow-hidden rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
    >
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        minZoom={0.05}
        nodesDraggable={false}
        elementsSelectable
        onNodeClick={(_event, node) => {
          const findingId = findingByNodeId.get(node.id);
          if (findingId !== undefined) {
            router.push(
              `/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`,
            );
          }
        }}
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
