import Link from "next/link";
import { redirect } from "next/navigation";
import { FindingsPageSchema } from "@changeimpact/core/api";
import { RiskBadge } from "@/components/risk-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  CLASSIFICATIONS,
  CERTAINTIES,
  FINDING_LIMITS,
  RISK_BANDS,
  findingsQueryString,
  formatPercent,
  nextPageParams,
  parseFindingsParams,
  type FindingsParams,
} from "@/lib/findings-query";
import { apiFetch, requireSession } from "@/lib/api-server";

function filterHref(runId: string, params: FindingsParams): string {
  return `/runs/${encodeURIComponent(runId)}/findings${findingsQueryString(params)}`;
}

const selectClass =
  "rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";
const inputClass =
  "w-28 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900";

export default async function FindingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  if (session === null) redirect("/login");
  const { runId } = await params;
  const filters = parseFindingsParams(await searchParams);

  const result = await apiFetch(
    session,
    `/v1/analyses/${encodeURIComponent(runId)}/findings${findingsQueryString(filters)}`,
    FindingsPageSchema,
  );
  if (result.ok === false && result.unauthorized === true) {
    redirect("/login");
  }
  if (result.ok === false) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Findings</h1>
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          Could not load findings for this run ({result.detail}). It may not
          have a completed report yet.{" "}
          <Link href={`/runs/${encodeURIComponent(runId)}`} className="underline">
            Back to run summary
          </Link>
        </div>
      </div>
    );
  }
  const page = result.data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Findings</h1>
        <span className="text-sm text-zinc-500 dark:text-zinc-400">
          {page.total} matching
        </span>
        <Link
          href={`/runs/${encodeURIComponent(runId)}`}
          className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        >
          Run summary
        </Link>
      </div>

      {filters.dropped.length > 0 ? (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Ignored invalid filter value(s): {filters.dropped.join(", ")}.
        </p>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Filter findings</CardTitle>
        </CardHeader>
        <CardContent>
          <form
            method="get"
            action={`/runs/${encodeURIComponent(runId)}/findings`}
            className="flex flex-wrap items-end gap-3"
            aria-label="Filter findings"
          >
            <div>
              <label htmlFor="band" className="mb-1 block text-xs font-medium">
                Risk band
              </label>
              <select id="band" name="band" className={selectClass} defaultValue={filters.band ?? ""}>
                <option value="">Any</option>
                {RISK_BANDS.map((band) => (
                  <option key={band} value={band}>
                    {band}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="classification" className="mb-1 block text-xs font-medium">
                Classification
              </label>
              <select
                id="classification"
                name="classification"
                className={selectClass}
                defaultValue={filters.classification ?? ""}
              >
                <option value="">Any</option>
                {CLASSIFICATIONS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="certainty" className="mb-1 block text-xs font-medium">
                Certainty
              </label>
              <select
                id="certainty"
                name="certainty"
                className={selectClass}
                defaultValue={filters.certainty ?? ""}
              >
                <option value="">Any</option>
                {CERTAINTIES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="minConfidence" className="mb-1 block text-xs font-medium">
                Min confidence (0–1)
              </label>
              <input
                id="minConfidence"
                name="minConfidence"
                type="number"
                min="0"
                max="1"
                step="0.05"
                className={inputClass}
                defaultValue={filters.minConfidence ?? ""}
              />
            </div>
            <div>
              <label htmlFor="limit" className="mb-1 block text-xs font-medium">
                Page size
              </label>
              <select id="limit" name="limit" className={selectClass} defaultValue={String(filters.limit)}>
                {FINDING_LIMITS.map((limit) => (
                  <option key={limit} value={limit}>
                    {limit}
                  </option>
                ))}
              </select>
            </div>
            <Button type="submit">Apply filters</Button>
            <Link
              href={`/runs/${encodeURIComponent(runId)}/findings`}
              className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
            >
              Clear
            </Link>
          </form>
        </CardContent>
      </Card>

      {page.findings.length === 0 ? (
        <p className="rounded-md border border-dashed border-zinc-300 px-4 py-8 text-center text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-300">
          No findings match these filters.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
          <table className="w-full min-w-[820px] text-left text-sm">
            <caption className="sr-only">Findings for this run, ordered by risk</caption>
            <thead className="border-b border-zinc-200 bg-zinc-50 text-xs uppercase text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">Target</th>
                <th scope="col" className="px-4 py-2 font-medium">Classification</th>
                <th scope="col" className="px-4 py-2 font-medium">Depth</th>
                <th scope="col" className="px-4 py-2 font-medium">Certainty</th>
                <th scope="col" className="px-4 py-2 font-medium">Confidence</th>
                <th scope="col" className="px-4 py-2 font-medium">Risk</th>
                <th scope="col" className="px-4 py-2 font-medium">Links</th>
              </tr>
            </thead>
            <tbody>
              {page.findings.map((finding) => (
                <tr key={finding.id} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800">
                  <td className="px-4 py-2.5">
                    <span className="font-mono text-xs break-all">{finding.targetPath}</span>
                    <span className="ml-2 text-xs text-zinc-500 dark:text-zinc-400">
                      {finding.targetType}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">{finding.classification}</td>
                  <td className="px-4 py-2.5 font-mono">{finding.depth}</td>
                  <td className="px-4 py-2.5">{finding.certainty}</td>
                  <td className="px-4 py-2.5 font-mono">{formatPercent(finding.confidence)}</td>
                  <td className="px-4 py-2.5">
                    <RiskBadge band={finding.riskBand} score={finding.riskScore} />
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    <Link
                      href={`/runs/${encodeURIComponent(runId)}/findings/${encodeURIComponent(finding.id)}`}
                      className="font-medium text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
                    >
                      Detail
                    </Link>{" "}
                    <Link
                      href={`/runs/${encodeURIComponent(runId)}/graph?rootId=${encodeURIComponent(finding.id)}&depth=2`}
                      className="text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
                    >
                      Graph
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {page.nextCursor !== null ? (
        <nav aria-label="Findings pagination">
          <Link
            href={filterHref(runId, nextPageParams(filters, page.nextCursor))}
            className="text-sm font-medium text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
          >
            Next page
          </Link>
        </nav>
      ) : null}
    </div>
  );
}
