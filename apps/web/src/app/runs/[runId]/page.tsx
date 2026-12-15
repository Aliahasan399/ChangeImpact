import Link from "next/link";
import { redirect } from "next/navigation";
import {
  RepositoryListResponseSchema,
  RunSummaryResponseSchema,
} from "@changeimpact/core/api";
import { parseImpactReport, type ImpactReport } from "@changeimpact/report";
import { AlertTriangle } from "lucide-react";
import { LiveRunProgress } from "@/components/live-run-progress";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiFetch, requireSession } from "@/lib/api-server";
import { apiBaseUrl } from "@/lib/session";

function formatTime(iso: string | null): string {
  if (iso === null) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function countBy<T extends string>(values: readonly T[]): [T, number][] {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

async function fetchReport(
  token: string,
  runId: string,
): Promise<ImpactReport | null> {
  try {
    const res = await fetch(
      `${apiBaseUrl()}/v1/analyses/${encodeURIComponent(runId)}/report?format=json`,
      {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) return null;
    return parseImpactReport((await res.json()) as unknown);
  } catch {
    return null;
  }
}

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ runId: string }>;
}) {
  const session = await requireSession();
  if (session === null) redirect("/login");
  const { runId } = await params;

  const [runResult, reposResult] = await Promise.all([
    apiFetch(session, `/v1/analyses/${encodeURIComponent(runId)}`, RunSummaryResponseSchema),
    apiFetch(session, "/v1/repositories", RepositoryListResponseSchema),
  ]);
  if (runResult.ok === false && runResult.unauthorized === true) {
    redirect("/login");
  }
  if (runResult.ok === false) {
    return (
      <div
        role="alert"
        className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
      >
        Could not load this run ({runResult.detail}).{" "}
        <Link href="/runs" className="underline">
          Back to runs
        </Link>
      </div>
    );
  }
  const run = runResult.data;
  const repoName =
    reposResult.ok === true
      ? (reposResult.data.repositories.find((r) => r.id === run.repositoryId)
          ?.displayName ?? "repository")
      : "repository";
  const report =
    run.status === "completed" ? await fetchReport(session.token, run.id) : null;

  const bandCounts =
    report !== null && report.schemaVersion === "1.1"
      ? countBy(report.riskAssessments.map((a) => a.band))
      : [];
  const classCounts =
    report !== null
      ? countBy(report.findings.map((f) => f.classification))
      : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Run summary</h1>
        <StatusBadge status={run.status} />
        <Link href="/runs" className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300">
          All runs
        </Link>
        {run.status === "completed" ? (
          <>
            <Link href={`/runs/${encodeURIComponent(run.id)}/findings`} className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300">
              Findings
            </Link>
            <Link href={`/runs/${encodeURIComponent(run.id)}/graph`} className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300">
              Graph
            </Link>
          </>
        ) : null}
      </div>

      {run.partial === true ? (
        <p
          role="status"
          className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
        >
          <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />
          This analysis is partial — some results were truncated or unavailable. Gaps are listed in the report.
        </p>
      ) : null}
      {run.status === "failed" ? (
        <p
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          Analysis failed ({run.errorCode ?? "unknown error"}). No report was produced.
        </p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Analysis</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Repository</dt>
              <dd className="font-medium">{repoName}</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Comparison</dt>
              <dd className="font-mono text-xs">
                {run.base} → {run.worktree ? "WORKING_TREE" : (run.head ?? "HEAD")} ({run.comparison})
              </dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Created</dt>
              <dd>{formatTime(run.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Completed</dt>
              <dd>{formatTime(run.completedAt)}</dd>
            </div>
            {run.analysisId !== null ? (
              <div className="sm:col-span-2">
                <dt className="text-zinc-500 dark:text-zinc-400">Analysis ID</dt>
                <dd className="font-mono text-xs break-all">{run.analysisId}</dd>
              </div>
            ) : null}
          </dl>
        </CardContent>
      </Card>

      {report !== null ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Changed files", report.scan.fileChangeCount],
              ["Symbol changes", report.scan.symbolChangeCount],
              ["Findings", report.scan.findingCount],
              ["Evidence rows", report.scan.evidenceCount],
              ["Recommendations", run.summary?.recommendationCount ?? "—"],
              ["Test gaps", run.summary?.testGapCount ?? "—"],
              ["Risk assessments", run.summary?.riskAssessmentCount ?? "—"],
              ["Gaps", report.scan.gapCount],
            ].map(([label, value]) => (
              <Card key={label as string}>
                <CardContent className="pt-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                    {label}
                  </p>
                  <p className="mt-1 text-2xl font-semibold">{value}</p>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Findings by risk band</CardTitle>
              </CardHeader>
              <CardContent>
                {bandCounts.length === 0 ? (
                  <p className="text-sm text-zinc-600 dark:text-zinc-300">
                    No risk assessments in this report.
                  </p>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {bandCounts.map(([band, count]) => (
                      <li key={band} className="flex justify-between">
                        <span className="capitalize">{band}</span>
                        <span className="font-mono">{count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Findings by classification</CardTitle>
              </CardHeader>
              <CardContent>
                {classCounts.length === 0 ? (
                  <p className="text-sm text-zinc-600 dark:text-zinc-300">
                    No findings in this report.
                  </p>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {classCounts.map(([kind, count]) => (
                      <li key={kind} className="flex justify-between">
                        <span>{kind}</span>
                        <span className="font-mono">{count}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      ) : run.status === "completed" ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          The stored report could not be loaded or failed validation.
        </p>
      ) : run.status === "queued" || run.status === "running" ? (
        <LiveRunProgress runId={run.id} initialStatus={run.status} />
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          This run has no report yet.
        </p>
      )}
    </div>
  );
}
