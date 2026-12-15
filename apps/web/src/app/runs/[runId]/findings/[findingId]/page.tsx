import Link from "next/link";
import { redirect } from "next/navigation";
import { FindingDetailResponseSchema } from "@changeimpact/core/api";
import { ExplainWithAi } from "@/components/explain-with-ai";
import { RiskBadge } from "@/components/risk-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatPercent } from "@/lib/findings-query";
import { apiFetch, requireSession } from "@/lib/api-server";

export default async function FindingDetailPage({
  params,
}: {
  params: Promise<{ runId: string; findingId: string }>;
}) {
  const session = await requireSession();
  if (session === null) redirect("/login");
  const { runId, findingId } = await params;

  const result = await apiFetch(
    session,
    `/v1/analyses/${encodeURIComponent(runId)}/findings/${encodeURIComponent(findingId)}`,
    FindingDetailResponseSchema,
  );
  if (result.ok === false && result.unauthorized === true) {
    redirect("/login");
  }
  if (result.ok === false) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Finding detail</h1>
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
        >
          Could not load this finding ({result.detail}). It may not exist in
          this run.{" "}
          <Link href={`/runs/${encodeURIComponent(runId)}/findings`} className="underline">
            Back to findings
          </Link>
        </div>
      </div>
    );
  }
  const detail = result.data;
  const { finding, riskAssessment } = detail;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight break-all">
          {finding.targetPath}
        </h1>
        <RiskBadge band={riskAssessment?.band ?? finding.riskBand} score={riskAssessment?.score ?? finding.riskScore} />
        <Link
          href={`/runs/${encodeURIComponent(runId)}/findings`}
          className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        >
          All findings
        </Link>
        <Link
          href={`/runs/${encodeURIComponent(runId)}/graph?rootId=${encodeURIComponent(finding.id)}&depth=2`}
          className="text-sm text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
        >
          View in graph
        </Link>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Finding</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Target</dt>
              <dd className="font-mono text-xs break-all">
                {finding.targetType}: {finding.targetId}
              </dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Classification</dt>
              <dd>{finding.classification}</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Depth</dt>
              <dd className="font-mono">{finding.depth}</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Certainty / confidence</dt>
              <dd>
                {finding.certainty} · {formatPercent(finding.confidence)}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-zinc-500 dark:text-zinc-400">Seed</dt>
              <dd className="font-mono text-xs break-all">{finding.seedId}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Evidence path</CardTitle>
        </CardHeader>
        <CardContent>
          {detail.evidencePath.length === 0 ? (
            <p className="text-sm text-zinc-600 dark:text-zinc-300">No evidence steps recorded.</p>
          ) : (
            <ol className="space-y-2 text-sm">
              {detail.evidencePath.map((step) => (
                <li key={`${step.position}-${step.evidenceId}`} className="border-l-2 border-zinc-200 pl-3 dark:border-zinc-700">
                  <p className="font-medium">
                    Step {step.position + 1}:{" "}
                    {step.evidence !== null ? step.evidence.kind : "unresolved evidence"}
                  </p>
                  {step.evidence !== null ? (
                    <p className="mt-0.5 text-zinc-600 dark:text-zinc-300">
                      <span className="font-mono text-xs break-all">{step.evidence.filePath}</span>
                      {step.evidence.spanStart !== undefined &&
                      step.evidence.spanEnd !== undefined
                        ? ` · lines ${step.evidence.spanStart}–${step.evidence.spanEnd}`
                        : step.evidence.spanStart !== undefined
                          ? ` · from line ${step.evidence.spanStart}`
                          : step.evidence.spanEnd !== undefined
                            ? ` · to line ${step.evidence.spanEnd}`
                            : ""}
                      {step.evidence.specifier !== undefined
                        ? ` · specifier ${step.evidence.specifier}`
                        : ""}{" "}
                      · {step.evidence.certainty} · {formatPercent(step.evidence.confidence)}
                      <span className="block font-mono text-xs text-zinc-500 dark:text-zinc-400 break-all">
                        {step.evidence.id} via {step.evidence.edgeId}
                      </span>
                    </p>
                  ) : (
                    <p className="mt-0.5 font-mono text-xs text-zinc-500 dark:text-zinc-400 break-all">
                      {step.evidenceId}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Risk assessment</CardTitle>
          </CardHeader>
          <CardContent>
            {riskAssessment === null ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">No risk assessment for this finding.</p>
            ) : (
              <>
                <p className="text-sm">
                  Score <span className="font-mono font-semibold">{riskAssessment.score}</span> ({riskAssessment.band},{" "}
                  {riskAssessment.mode} mode, model {riskAssessment.modelVersion})
                </p>
                <table className="mt-3 w-full text-left text-xs">
                  <caption className="sr-only">Risk factors and contributions</caption>
                  <thead className="text-zinc-500 dark:text-zinc-400">
                    <tr>
                      <th scope="col" className="py-1 pr-2 font-medium">Factor</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Raw</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Normalized</th>
                      <th scope="col" className="py-1 pr-2 font-medium">Weight</th>
                      <th scope="col" className="py-1 font-medium">Contribution</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono">
                    {riskAssessment.factors.map((factor) => (
                      <tr key={factor.id} className="border-t border-zinc-100 dark:border-zinc-800">
                        <td className="py-1.5 pr-2 break-all">{factor.id}</td>
                        <td className="py-1.5 pr-2">{factor.rawValue}</td>
                        <td className="py-1.5 pr-2">{factor.normalized.toFixed(2)}</td>
                        <td className="py-1.5 pr-2">{factor.weight.toFixed(2)}</td>
                        <td className="py-1.5">{formatPercent(factor.contribution)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Coverage</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.coverageObservation === null ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">No coverage observation.</p>
            ) : detail.coverageObservation.kind === "symbol" ? (
              <dl className="space-y-1 text-sm">
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">State: </dt><dd className="inline">{detail.coverageObservation.state}</dd></div>
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">Fraction: </dt><dd className="inline font-mono">{detail.coverageObservation.fraction === null ? "—" : formatPercent(detail.coverageObservation.fraction)}</dd></div>
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">Path: </dt><dd className="inline font-mono text-xs break-all">{detail.coverageObservation.path}</dd></div>
              </dl>
            ) : (
              <dl className="space-y-1 text-sm">
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">Format: </dt><dd className="inline">{detail.coverageObservation.format}{detail.coverageObservation.stale ? " (stale)" : ""}</dd></div>
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">Fraction: </dt><dd className="inline font-mono">{detail.coverageObservation.fraction === null ? "—" : formatPercent(detail.coverageObservation.fraction)}</dd></div>
                <div><dt className="inline text-zinc-500 dark:text-zinc-400">Path: </dt><dd className="inline font-mono text-xs break-all">{detail.coverageObservation.path}</dd></div>
              </dl>
            )}
          </CardContent>
        </Card>
      </div>

      <ExplainWithAi runId={runId} findingId={finding.id} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Recommended tests</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.recommendations.length === 0 ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">No test recommendations.</p>
            ) : (
              <ul className="space-y-3 text-sm">
                {detail.recommendations.map((rec) => (
                  <li key={rec.id} className="border-b border-zinc-100 pb-2 last:border-0 dark:border-zinc-800">
                    <p className="font-mono text-xs break-all">{rec.testPath}</p>
                    <p className="mt-0.5 text-zinc-600 dark:text-zinc-300">
                      Tier {rec.tier} · {rec.certainty} · {formatPercent(rec.confidence)}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">{rec.basis}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Test gaps and linked gaps</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.testGaps.length === 0 && detail.linkedGaps.length === 0 ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-300">No gaps recorded for this finding.</p>
            ) : (
              <div className="space-y-4 text-sm">
                {detail.testGaps.length > 0 ? (
                  <ul className="space-y-2">
                    {detail.testGaps.map((gap) => (
                      <li key={gap.id}>
                        <span className="font-mono text-xs">{gap.coverageState}</span> — {gap.reason}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {detail.linkedGaps.length > 0 ? (
                  <ul className="space-y-2">
                    {detail.linkedGaps.map((gap, index) => (
                      <li key={`${gap.code}-${index}`}>
                        <span className="font-mono text-xs">{gap.code}</span> ×{gap.count} — {gap.detail}
                        {gap.filePath !== undefined ? (
                          <span className="block font-mono text-xs text-zinc-500 dark:text-zinc-400 break-all">{gap.filePath}</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
