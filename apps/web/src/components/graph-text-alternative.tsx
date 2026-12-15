import Link from "next/link";
import type { GraphProjectionResponse } from "@changeimpact/core/api";

/**
 * Keyboard/screen-reader alternative to the canvas (ADR-033 §9): the same
 * bounded projection as lists, with finding nodes linking to detail pages.
 */
export function GraphTextAlternative({
  graph,
  runId,
}: {
  graph: GraphProjectionResponse;
  runId: string;
}) {
  return (
    <section aria-label="Graph nodes and edges (text alternative)" className="space-y-4">
      <div>
        <h2 className="text-base font-semibold">Nodes</h2>
        <ul className="mt-2 space-y-1 text-sm">
          {graph.nodes.map((node) => {
            const findingId = node.data?.["findingId"];
            return (
              <li key={node.id} className="flex flex-wrap items-baseline gap-2">
                <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs dark:bg-zinc-800">
                  {node.kind}
                </span>
                <span className="break-all">{node.label}</span>
                {node.kind === "finding" &&
                typeof findingId === "string" &&
                findingId.length > 0 ? (
                  <Link
                    href={`/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`}
                    className="text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
                  >
                    Open finding
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
      <div>
        <h2 className="text-base font-semibold">Edges</h2>
        {graph.edges.length === 0 ? (
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300">No edges in this projection.</p>
        ) : (
          <ul className="mt-2 space-y-1 font-mono text-xs break-all">
            {graph.edges.map((edge) => (
              <li key={edge.id}>
                {edge.from} —{edge.kind}→ {edge.to}
                {edge.certainty !== undefined ? ` (${edge.certainty})` : ""}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
