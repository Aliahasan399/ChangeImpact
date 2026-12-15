import { redirect } from "next/navigation";
import {
  AiConsentStatusResponseSchema,
  AuthMeResponseSchema,
  RepositoryListResponseSchema,
} from "@changeimpact/core/api";
import { AiConsentPanel } from "@/components/ai-consent-panel";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiFetch, requireSession } from "@/lib/api-server";

const HEX64_RE = /^[a-f0-9]{64}$/u;

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  if (session === null) redirect("/login");
  const params = await searchParams;
  const repoParam = Array.isArray(params["repo"])
    ? params["repo"][0]
    : params["repo"];
  const selectedRepo =
    repoParam !== undefined && HEX64_RE.test(repoParam) ? repoParam : undefined;

  const [meResult, reposResult] = await Promise.all([
    apiFetch(session, "/v1/auth/me", AuthMeResponseSchema),
    apiFetch(session, "/v1/repositories", RepositoryListResponseSchema),
  ]);
  if (meResult.ok === false && meResult.unauthorized === true) {
    redirect("/login");
  }
  if (reposResult.ok === false && reposResult.unauthorized === true) {
    redirect("/login");
  }

  const repositories =
    reposResult.ok === true ? reposResult.data.repositories : [];
  const selectedRegistered =
    selectedRepo !== undefined &&
    repositories.some((r) => r.gitRepositoryId === selectedRepo)
      ? selectedRepo
      : undefined;
  const activeRepoId = selectedRegistered ?? repositories[0]?.gitRepositoryId;
  const activeRepo = repositories.find(
    (r) => r.gitRepositoryId === activeRepoId,
  );

  const consentResult =
    activeRepoId !== undefined
      ? await apiFetch(
          session,
          `/v1/ai/consent?repositoryId=${encodeURIComponent(activeRepoId)}`,
          AiConsentStatusResponseSchema,
        )
      : null;
  if (
    consentResult !== null &&
    consentResult.ok === false &&
    consentResult.unauthorized === true
  ) {
    redirect("/login");
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>

      <Card>
        <CardHeader>
          <CardTitle>Connection &amp; session</CardTitle>
        </CardHeader>
        <CardContent>
          {meResult.ok === true ? (
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">API connection</dt>
                <dd className="font-medium text-emerald-700 dark:text-emerald-300">Connected</dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">Workspace</dt>
                <dd className="font-mono text-xs break-all">{meResult.data.workspaceId}</dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">Token scopes</dt>
                <dd className="font-mono text-xs break-all">
                  {meResult.data.scopes.join(", ") || "none"}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">Token expires</dt>
                <dd className="font-mono text-xs">
                  {meResult.data.expiresAt ?? "never"}
                </dd>
              </div>
            </dl>
          ) : (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              API unreachable or token rejected ({meResult.detail}). Check
              that the API is running, then reload.
            </p>
          )}
          <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
            Your bearer token is held only in this web process memory behind
            an HttpOnly session cookie; restarting the web server signs you
            out. Session scopes at sign-in:{" "}
            <span className="font-mono">{session.scopes.join(", ") || "none"}</span>.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Server AI consent</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {repositories.length === 0 ? (
            <p className="text-sm text-zinc-600 dark:text-zinc-300">
              {reposResult.ok === true
                ? "No repositories are registered yet."
                : "Repositories could not be loaded from the API."}
            </p>
          ) : (
            <>
              <form
                method="get"
                action="/settings"
                className="flex flex-wrap items-end gap-3"
                aria-label="Choose repository for AI consent"
              >
                <div>
                  <label htmlFor="repo" className="mb-1 block text-xs font-medium">
                    Repository
                  </label>
                  <select
                    id="repo"
                    name="repo"
                    defaultValue={activeRepoId ?? ""}
                    className="rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    {repositories.map((repo) => (
                      <option key={repo.id} value={repo.gitRepositoryId}>
                        {repo.displayName}
                      </option>
                    ))}
                  </select>
                </div>
                <Button type="submit" variant="outline">
                  Load consent
                </Button>
              </form>
              <p className="text-sm text-zinc-600 dark:text-zinc-300">
                Repository:{" "}
                <span className="font-medium">{activeRepo?.displayName ?? "repository"}</span>{" "}
                <span className="font-mono text-xs break-all text-zinc-500 dark:text-zinc-400">
                  {activeRepoId}
                </span>
              </p>
              <AiConsentPanel
                key={activeRepoId ?? "none"}
                status={
                  consentResult !== null && consentResult.ok === true
                    ? consentResult.data
                    : null
                }
              />
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
