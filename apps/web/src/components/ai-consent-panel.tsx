"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { AiConsentStatusResponse } from "@changeimpact/core/api";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";

const CSRF_HEADERS = { "x-changeimpact-request": "1" } as const;

/**
 * Server AI consent controls (ADR-033): grant requires an explicit
 * retention acknowledgement checkbox; identity shown is the server-env
 * derived public identity — the browser cannot choose provider/key/model.
 */
export function AiConsentPanel({
  status,
}: {
  status: AiConsentStatusResponse | null;
}) {
  const router = useRouter();
  const [current, setCurrent] = useState<AiConsentStatusResponse | null>(status);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === null && current === null) {
    return (
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">
        Could not load AI consent status from the API.
      </p>
    );
  }
  const effective = current ?? status;
  if (effective === null) return null;
  const repositoryId = effective.repositoryId;

  async function apply(
    action: "grant" | "revoke",
  ): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res =
        action === "grant"
          ? await fetch("/api/ai/consent", {
              method: "POST",
              headers: { "content-type": "application/json", ...CSRF_HEADERS },
              body: JSON.stringify({
                repositoryId,
                retentionAcknowledged: true,
              }),
            })
          : await fetch(
              `/api/ai/consent?repositoryId=${encodeURIComponent(repositoryId)}`,
              { method: "DELETE", headers: { ...CSRF_HEADERS } },
            );
      if (!res.ok) {
        setError(
          action === "grant"
            ? "Grant failed. The server may have AI disabled, unconfigured, or the session may lack the admin scope."
            : "Revoke failed. Try again or check the server.",
        );
        return;
      }
      const next = (await res.json()) as AiConsentStatusResponse;
      setCurrent(next);
      setAcknowledged(false);
      router.refresh();
    } catch {
      setError("Could not reach the server. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="flex items-center gap-2 font-medium" role="status">
        {effective.granted ? (
          <>
            <ShieldCheck aria-hidden="true" className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            Consent granted for this repository
          </>
        ) : (
          <>
            <ShieldOff aria-hidden="true" className="h-4 w-4 text-zinc-500" />
            No valid consent{effective.reason !== null ? ` (${effective.reason})` : ""}
          </>
        )}
      </p>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-zinc-500 dark:text-zinc-400">Server AI enabled</dt>
          <dd>{effective.featuresEnabled && effective.workspaceAllowed ? "yes" : "no"}</dd>
        </div>
        <div>
          <dt className="text-zinc-500 dark:text-zinc-400">Provider configured</dt>
          <dd>{effective.configured ? "yes" : "no"}</dd>
        </div>
        {effective.identity !== null ? (
          <>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Provider</dt>
              <dd className="font-mono text-xs break-all">{effective.identity.providerId} ({effective.identity.providerKind})</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Model</dt>
              <dd className="font-mono text-xs break-all">{effective.identity.modelId}</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Prompt / payload budget</dt>
              <dd className="font-mono text-xs">{effective.identity.promptVersion} · {effective.identity.maxPayloadBytes} bytes</dd>
            </div>
            <div>
              <dt className="text-zinc-500 dark:text-zinc-400">Endpoint identity</dt>
              <dd className="font-mono text-xs break-all">{effective.identity.endpointIdentity}</dd>
            </div>
          </>
        ) : null}
        {effective.record !== null ? (
          <div>
            <dt className="text-zinc-500 dark:text-zinc-400">Record</dt>
            <dd className="font-mono text-xs">
              granted {effective.record.grantedAt}
              {effective.record.revokedAt !== null
                ? ` · revoked ${effective.record.revokedAt}`
                : ""}
            </dd>
          </div>
        ) : null}
      </dl>

      {effective.granted ? (
        <Button variant="outline" disabled={busy} onClick={() => void apply("revoke")}>
          {busy ? "Revoking…" : "Revoke consent"}
        </Button>
      ) : (
        <div className="space-y-2">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              I understand that finding evidence for this repository will be
              sent to the configured AI provider under its data-retention
              policy when I request an explanation.
            </span>
          </label>
          <Button
            disabled={busy || !acknowledged || !effective.configured}
            onClick={() => void apply("grant")}
          >
            {busy ? "Granting…" : "Grant consent"}
          </Button>
          {!effective.configured ? (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Grant is unavailable until the server operator configures a
              provider (kind, base URL, model) in the server environment.
            </p>
          ) : null}
        </div>
      )}
      {error !== null ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
