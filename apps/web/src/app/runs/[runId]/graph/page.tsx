import Link from "next/link";
import { redirect } from "next/navigation";
import { GraphProjectionResponseSchema } from "@changeimpact/core/api";
import { GraphExplorer } from "@/components/graph-explorer";
import { GraphTextAlternative } from "@/components/graph-text-alternative";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { parseGraphParams } from "@/lib/findings-query";
import { apiFetch, requireSession } from "@/lib/api-server";

export default async function GraphPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  if (session === null) redirect("/login");
  const { runId } = await params;
  const { rootId, depth, dropped } = parseGraphParams(await searchParams);
  const runSegment = encodeURIComponent(runId);

  const form = (
    <Card>
      <CardHeader>
        <CardTitle>Explore graph</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action={`/runs/${runSegment}/graph`}
          className="flex flex-wrap items-end gap-3"
          aria-label="Choose graph root"
        >
          <div className="min-w-64 flex-1">
            <label htmlFor="rootId" className="mb-1 block text-xs font-medium">
              Root: finding ID, target ID, or target path
            </label>
            <input
              id="rootId"
              name="rootId"
              required
              maxLength={1024}
              defaultValue={rootId ?? ""}
              placeholder="e.g. a finding id from the findings list"
              className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
          </div>
          <div>
            <label htmlFor="depth" className="mb-1 block text-xs font-medium">
              Depth (0–4)
            </label>
            <select
              id="depth"
              name="depth"
              defaultValue={String(depth)}
              className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            >
              {[0, 1, 2, 3, 4].map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit">Load graph</Button>
        </form>
        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
          Bounded server projection (defaults 200 nodes / 400 edges, schema
          max 500/1000; truncation is reported below). Open a finding from
          the{" "}
          <Link href={`/runs/${runSegment}/findings`} className="underline">
            findings list
          </Link>{" "}
          and use its Graph link, or paste an ID here.
        </p>
        {dropped.length > 0 ? (
          <p role="status" className="mt-2 text-xs text-amber-700 dark:text-amber-300">
            Ignored invalid value(s): {dropped.join(", ")}.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );

  if (rootId === undefined) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">Evidence graph</h1>
        {form}
      </div>
    );
  }

  const search = new URLSearchParams({ rootId, depth: String(depth) });
  const result = await apiFetch(
    session,
    `/v1/analyses/${runSegment}/graph?${search.toString()}`,
    GraphProjectionResponseSchema,
  );
  if (result.ok === false && result.unauthorized === true) {
    redirect("/login");
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Evidence graph</h1>
        <Link
          href={`/runs/${runSegment}/findings`}
          className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        >
          Findings
        </Link>
        <Link
          href={`/runs/${runSegment}`}
          className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        >
          Run summary
        </Link>
      </div>
      {form}
      {result.ok === false ? (
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          Could not load the graph ({result.detail}). The root may not exist
          in this run, or the run may not be completed yet.
        </div>
      ) : (
        <>
          <p role="status" className="text-sm text-zinc-600 dark:text-zinc-300">
            Showing {result.data.nodes.length} nodes and{" "}
            {result.data.edges.length} edges at depth {result.data.depth}.
            {result.data.truncated
              ? ` Truncated: ${result.data.omittedNodes} nodes and ${result.data.omittedEdges} edges omitted by the server caps.`
              : ""}
          </p>
          <GraphExplorer nodes={result.data.nodes} edges={result.data.edges} runId={runId} />
          <GraphTextAlternative graph={result.data} runId={runId} />
        </>
      )}
    </div>
  );
}
