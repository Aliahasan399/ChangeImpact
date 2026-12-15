"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";

export interface RepositoryOption {
  id: string;
  displayName: string;
}

/**
 * Start-analysis form (ADR-033): POSTs through the server-side proxy with
 * a per-submission Idempotency-Key; navigation refreshes server data.
 */
export function StartAnalysisForm({
  repositories,
}: {
  repositories: RepositoryOption[];
}) {
  const router = useRouter();
  const [repositoryId, setRepositoryId] = useState(repositories[0]?.id ?? "");
  const [base, setBase] = useState("");
  const [head, setHead] = useState("");
  const [worktree, setWorktree] = useState(false);
  const [comparison, setComparison] = useState<"merge-base" | "direct">(
    "merge-base",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One Idempotency-Key per form-fill (MEDIUM-4): retries after a lost
  // response reuse the key; rotates on material field changes/success.
  const idempotencyKeyRef = useRef(crypto.randomUUID());
  useEffect(() => {
    idempotencyKeyRef.current = crypto.randomUUID();
  }, [repositoryId, base, head, worktree, comparison]);

  if (repositories.length === 0) {
    return (
      <p className="text-sm text-zinc-600 dark:text-zinc-300">
        No repositories are registered yet. Register one with an admin
        token via the API, then start an analysis here.
      </p>
    );
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/analyses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-changeimpact-request": "1",
          "idempotency-key": idempotencyKeyRef.current,
        },
        body: JSON.stringify({
          repositoryId,
          base,
          ...(worktree ? { worktree: true } : head.length > 0 ? { head } : {}),
          comparison,
        }),
      });
      if (!res.ok) {
        setError("The API rejected this analysis request. Check the refs and try again.");
        return;
      }
      const run = (await res.json()) as { id: string };
      idempotencyKeyRef.current = crypto.randomUUID();
      router.push(`/runs/${encodeURIComponent(run.id)}`);
      router.refresh();
    } catch {
      setError("Could not reach the server. Is the API running?");
    } finally {
      setBusy(false);
    }
  }

  const inputClass =
    "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

  return (
    <form onSubmit={onSubmit} className="space-y-3" aria-label="Start analysis">
      <div>
        <label htmlFor="repository" className="mb-1 block text-sm font-medium">
          Repository
        </label>
        <select
          id="repository"
          className={inputClass}
          value={repositoryId}
          onChange={(event) => setRepositoryId(event.target.value)}
        >
          {repositories.map((repository) => (
            <option key={repository.id} value={repository.id}>
              {repository.displayName}
            </option>
          ))}
        </select>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="base" className="mb-1 block text-sm font-medium">
            Base ref
          </label>
          <input
            id="base"
            className={inputClass}
            value={base}
            required
            aria-describedby={error !== null ? "start-error" : undefined}
            aria-invalid={error !== null || undefined}
            onChange={(event) => setBase(event.target.value)}
            placeholder="main"
          />
        </div>
        <div>
          <label htmlFor="head" className="mb-1 block text-sm font-medium">
            Head ref
          </label>
          <input
            id="head"
            className={inputClass}
            value={head}
            disabled={worktree}
            onChange={(event) => setHead(event.target.value)}
            placeholder="HEAD"
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={worktree}
            onChange={(event) => setWorktree(event.target.checked)}
            className="h-4 w-4"
          />
          Working tree
        </label>
        <label className="flex items-center gap-2 text-sm">
          <span>Comparison</span>
          <select
            aria-label="Comparison mode"
            className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            value={comparison}
            onChange={(event) =>
              setComparison(event.target.value as "merge-base" | "direct")
            }
          >
            <option value="merge-base">merge-base</option>
            <option value="direct">direct</option>
          </select>
        </label>
      </div>
      {error !== null ? (
        <p id="start-error" role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={busy || repositoryId.length === 0 || base.length === 0}>
        <Play aria-hidden="true" className="h-4 w-4" />
        {busy ? "Starting…" : "Start analysis"}
      </Button>
    </form>
  );
}
