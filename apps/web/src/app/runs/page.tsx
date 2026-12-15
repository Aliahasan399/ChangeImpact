import Link from "next/link";
import { redirect } from "next/navigation";
import {
  AnalysisListResponseSchema,
  RepositoryListResponseSchema,
} from "@changeimpact/core/api";
import { StartAnalysisForm } from "@/components/start-analysis-form";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiFetch, requireSession } from "@/lib/api-server";

function formatTime(iso: string | null): string {
  if (iso === null) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export default async function RunsPage() {
  const session = await requireSession();
  if (session === null) redirect("/login");

  const [runsResult, reposResult] = await Promise.all([
    apiFetch(session, "/v1/analyses?limit=50", AnalysisListResponseSchema),
    apiFetch(session, "/v1/repositories", RepositoryListResponseSchema),
  ]);
  if (runsResult.ok === false && runsResult.unauthorized === true) {
    redirect("/login");
  }
  if (reposResult.ok === false && reposResult.unauthorized === true) {
    redirect("/login");
  }
  if (runsResult.ok === false) {
    return (
      <div role="alert" className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
        Could not load analyses ({runsResult.detail}).{" "}
        <Link href="/runs" className="underline">
          Retry
        </Link>
      </div>
    );
  }
  const repositories =
    reposResult.ok === true ? reposResult.data.repositories : [];
  const nameById = new Map(repositories.map((r) => [r.id, r.displayName]));
  const runs = runsResult.data.runs;

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Analysis runs</h1>

      <Card>
        <CardHeader>
          <CardTitle>Start an analysis</CardTitle>
        </CardHeader>
        <CardContent>
          <StartAnalysisForm
            repositories={repositories.map((r) => ({
              id: r.id,
              displayName: r.displayName,
            }))}
          />
        </CardContent>
      </Card>

      <section aria-label="Recent runs">
        {runs.length === 0 ? (
          <p className="rounded-md border border-dashed border-zinc-300 px-4 py-8 text-center text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-300">
            No analyses yet. Start one above against a registered repository.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
            <table className="w-full min-w-[720px] text-left text-sm">
              <caption className="sr-only">Recent analysis runs</caption>
              <thead className="border-b border-zinc-200 bg-zinc-50 text-xs uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">Repository</th>
                  <th scope="col" className="px-4 py-2 font-medium">Status</th>
                  <th scope="col" className="px-4 py-2 font-medium">Base → Head</th>
                  <th scope="col" className="px-4 py-2 font-medium">Started</th>
                  <th scope="col" className="px-4 py-2 font-medium">Findings</th>
                  <th scope="col" className="px-4 py-2 font-medium">View</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => (
                  <tr
                    key={run.id}
                    className="border-b border-zinc-100 last:border-0 dark:border-zinc-800"
                  >
                    <td className="px-4 py-2.5">
                      {nameById.get(run.repositoryId) ?? "repository"}
                    </td>
                    <td className="px-4 py-2.5">
                      <StatusBadge status={run.status} />
                      {run.partial === true ? (
                        <span className="ml-2 text-xs text-amber-700 dark:text-amber-300">
                          partial
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs">
                      {run.worktree ? `${run.base} → WORKING_TREE` : `${run.base} → ${run.head ?? "HEAD"}`}
                    </td>
                    <td className="px-4 py-2.5">{formatTime(run.startedAt ?? run.createdAt)}</td>
                    <td className="px-4 py-2.5">
                      {run.summary === null ? "—" : run.summary.findingCount}
                    </td>
                    <td className="px-4 py-2.5">
                      <Link
                        href={`/runs/${encodeURIComponent(run.id)}`}
                        className="font-medium text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
                      >
                        Open
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
