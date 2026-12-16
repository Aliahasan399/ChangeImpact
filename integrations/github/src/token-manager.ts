import { GitHubIntegrationError } from "./errors.js";
import { createAppJwt } from "./jwt.js";
import { GITHUB_API_BASE, GITHUB_API_VERSION } from "./client.js";

/**
 * Installation tokens (ADR-034 R-N): narrowed to one repository with an
 * explicit permission set, cached in memory per installation+repository,
 * refreshed 5 minutes before expiry, never persisted or logged. Token
 * validity derives from the response contract (`token` + `expires_at`),
 * never from token length or textual format.
 */
export const INSTALLATION_TOKEN_PERMISSIONS = {
  pull_requests: "read",
  issues: "write",
  checks: "write",
} as const;

export type InstallationPermission = keyof typeof INSTALLATION_TOKEN_PERMISSIONS;

export interface InstallationTokenManagerOptions {
  appId: string;
  privateKeyPem: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  timeoutMs?: number;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export class InstallationTokenManager {
  readonly #appId: string;
  readonly #privateKeyPem: string;
  readonly #fetchFn: typeof fetch;
  readonly #nowFn: () => number;
  readonly #timeoutMs: number;
  readonly #cache = new Map<string, CachedToken>();
  readonly #inflight = new Map<string, Promise<string>>();
  readonly #keyGenerations = new Map<string, number>();
  #generation = 0;

  #keyGeneration(key: string): number {
    return (this.#keyGenerations.get(key) ?? 0) + this.#generation * 1_000_000;
  }

  constructor(options: InstallationTokenManagerOptions) {
    this.#appId = options.appId;
    this.#privateKeyPem = options.privateKeyPem;
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#nowFn = options.nowFn ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  async getToken(
    installationId: number,
    repositoryId: number,
  ): Promise<string> {
    const key = `${installationId}:${repositoryId}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined && cached.expiresAtMs - this.#nowFn() > REFRESH_MARGIN_MS) {
      return cached.token;
    }
    const inflight = this.#inflight.get(key);
    if (inflight !== undefined) return inflight;
    const pending = this.#mint(
      installationId,
      repositoryId,
      key,
      this.#keyGeneration(key),
    );
    this.#inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      this.#inflight.delete(key);
    }
  }

  invalidate(installationId: number, repositoryId: number): void {
    const key = `${installationId}:${repositoryId}`;
    this.#cache.delete(key);
    this.#inflight.delete(key);
    // Mints started before invalidation must not re-cache afterwards.
    this.#keyGenerations.set(key, (this.#keyGenerations.get(key) ?? 0) + 1);
  }

  clear(): void {
    this.#cache.clear();
    // Mints started before clear() must not re-cache afterwards.
    this.#generation += 1;
  }

  async #mint(
    installationId: number,
    repositoryId: number,
    key: string,
    generation: number,
  ): Promise<string> {
    const jwt = createAppJwt({
      appId: this.#appId,
      privateKeyPem: this.#privateKeyPem,
      nowSeconds: Math.floor(this.#nowFn() / 1000),
    });
    let response: Response;
    try {
      response = await this.#fetchFn(
        `${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${jwt}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": GITHUB_API_VERSION,
            "user-agent": "changeimpact-github",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repository_ids: [repositoryId],
            permissions: { ...INSTALLATION_TOKEN_PERMISSIONS },
          }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        },
      );
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      throw new GitHubIntegrationError(
        timedOut ? "github_timeout" : "github_network",
        timedOut ? "GitHub API request timed out." : "GitHub API request failed.",
      );
    }
    if (!response.ok) {
      if (response.status === 401) {
        throw new GitHubIntegrationError(
          "github_auth_failed",
          "GitHub App authentication failed.",
          { status: response.status },
        );
      }
      if (response.status === 403) {
        // Heuristic: suspended installations and permission denials both
        // surface as 403 here; treated as installation-level failure.
        throw new GitHubIntegrationError(
          "github_installation_suspended",
          "GitHub installation token could not be created.",
          { status: response.status },
        );
      }
      throw new GitHubIntegrationError(
        "github_api_error",
        "GitHub installation token request failed.",
        { status: response.status },
      );
    }
    const text = await readCappedText(response, MAX_TOKEN_RESPONSE_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    const record = parsed as { token?: unknown; expires_at?: unknown };
    if (
      typeof record.token !== "string" ||
      record.token.length === 0 ||
      typeof record.expires_at !== "string"
    ) {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    const expiresAtMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    if (generation === this.#keyGeneration(key)) {
      this.#cache.set(key, { token: record.token, expiresAtMs });
    }
    return record.token;
  }
}

async function readCappedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined || reader === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let done: boolean;
    let value: Uint8Array | undefined;
    try {
      const step = await reader.read();
      done = step.done;
      value = step.value;
    } catch {
      throw new GitHubIntegrationError(
        "github_network",
        "GitHub API response stream failed.",
      );
    }
    if (done) break;
    const chunk = value as Uint8Array;
    total += chunk.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
