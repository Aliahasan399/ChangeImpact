"use client";

import { useState } from "react";
import Link from "next/link";
import {
  AiExplanationArtifactSchema,
  type AiExplanationArtifact,
} from "@changeimpact/core/api";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type ExplainState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string; showSettingsLink: boolean }
  | { kind: "done"; artifact: AiExplanationArtifact };

/**
 * Server AI explanation (ADR-033): POSTs through the session proxy; the
 * provider identity comes from server env only. AI output is rendered as
 * a separate, clearly-labelled artifact — never merged into the
 * deterministic report.
 */
export function ExplainWithAi({
  runId,
  findingId,
}: {
  runId: string;
  findingId: string;
}) {
  const [state, setState] = useState<ExplainState>({ kind: "idle" });

  async function onExplain(): Promise<void> {
    setState({ kind: "loading" });
    try {
      const res = await fetch(
        `/api/analyses/${encodeURIComponent(runId)}/explanations`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-changeimpact-request": "1",
          },
          body: JSON.stringify({ findingId, confirm: true }),
        },
      );
      if (!res.ok) {
        let code: string | null = null;
        try {
          code = ((await res.json()) as { code?: unknown }).code as string | null;
        } catch {
          code = null;
        }
        if (code === "ai_consent_required") {
          setState({
            kind: "error",
            message: "AI consent is required for this repository before an explanation can be generated.",
            showSettingsLink: true,
          });
        } else if (code === "ai_disabled") {
          setState({
            kind: "error",
            message: "Server AI features are disabled. Ask the operator to enable them in the server environment.",
            showSettingsLink: false,
          });
        } else if (code === "ai_not_configured") {
          setState({
            kind: "error",
            message: "The server AI provider is not configured.",
            showSettingsLink: false,
          });
        } else {
          setState({
            kind: "error",
            message: "The explanation request failed. Try again later.",
            showSettingsLink: false,
          });
        }
        return;
      }
      const parsed = AiExplanationArtifactSchema.safeParse(
        await res.json().catch(() => null),
      );
      if (!parsed.success) {
        setState({
          kind: "error",
          message: "The server returned an invalid explanation. Try again later.",
          showSettingsLink: false,
        });
        return;
      }
      setState({ kind: "done", artifact: parsed.data });
    } catch {
      setState({
        kind: "error",
        message: "Could not reach the server. Is the API running?",
        showSettingsLink: false,
      });
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>AI explanation</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          Optional AI-generated explanation, produced server-side under the
          recorded consent for this repository. It is separate from the
          deterministic report and does not change it.
        </p>
        <Button
          onClick={() => void onExplain()}
          disabled={state.kind === "loading"}
        >
          <Sparkles aria-hidden="true" className="h-4 w-4" />
          {state.kind === "loading"
            ? "Generating…"
            : state.kind === "done"
              ? "Regenerate explanation"
              : "Explain with AI"}
        </Button>
        {state.kind === "error" ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {state.message}{" "}
            {state.showSettingsLink ? (
              <Link href="/settings" className="underline">
                Open Settings to grant consent
              </Link>
            ) : null}
          </p>
        ) : null}
        {state.kind === "done" ? (
          <div className="space-y-3 text-sm">
            <p role="status" className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              {state.artifact.status === "ai-generated"
                ? "AI-generated"
                : "Deterministic fallback"}
              {" · "}
              {state.artifact.provider} · {state.artifact.model} ·{" "}
              {state.artifact.promptVersion}
            </p>
            <div>
              <h3 className="font-medium">Summary</h3>
              <p className="mt-0.5">{state.artifact.summary}</p>
            </div>
            <div>
              <h3 className="font-medium">Mechanism</h3>
              <p className="mt-0.5">{state.artifact.mechanism}</p>
            </div>
            <div>
              <h3 className="font-medium">Risk rationale</h3>
              <p className="mt-0.5">{state.artifact.riskRationale}</p>
            </div>
            {state.artifact.caveats.length > 0 ? (
              <div>
                <h3 className="font-medium">Caveats</h3>
                <ul className="mt-0.5 list-disc pl-5">
                  {state.artifact.caveats.map((caveat, index) => (
                    <li key={index}>{caveat}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div>
              <h3 className="font-medium">Claims</h3>
              <ul className="mt-0.5 space-y-1">
                {state.artifact.claims.map((claim, index) => (
                  <li key={index}>
                    {claim.text}{" "}
                    <span className="font-mono text-xs break-all text-zinc-500 dark:text-zinc-400">
                      [{claim.evidenceIds.join(", ")}]
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
