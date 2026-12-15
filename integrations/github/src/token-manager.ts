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
    const pending = this.#mint(installationId, repositoryId, key);
    this.#inflight.set(key, pending);
    try {
      return await pending;
    } finally {
      this.#inflight.delete(key);
    }
  }

  invalidate(installationId: number, repositoryId: number): void {
    this.#cache.delete(`${installationId}:${repositoryId}`);
  }

  clear(): void {
    this.#cache.clear();
  }

  async #mint(
    installationId: number,
    repositoryId: number,
    key: string,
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
      if (response.status === 401 || response.status === 403) {
        // Suspended installations and forbidden app credentials both land
        // here; status was verified by tests against the mock contract.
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
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_TOKEN_RESPONSE_BYTES) {
      throw new GitHubIntegrationError(
        "github_token_invalid",
        "GitHub installation token response is invalid.",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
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
    this.#cache.set(key, { token: record.token, expiresAtMs });
    return record.token;
  }
}
