import { GitHubIntegrationError } from "./errors.js";

/**
 * Bounded GitHub REST client (ADR-034 R-G): fixed API host + pinned API
 * version, timeouts, response caps, rate-limit awareness, and retries
 * only for operations the caller marks idempotent.
 */
export interface CheckAnnotationInput {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "failure" | "warning" | "notice";
  title: string;
  message: string;
}

export const GITHUB_API_BASE = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";

export interface GitHubRateLimit {
  limit: number | null;
  remaining: number | null;
  resetEpochSeconds: number | null;
}

export interface GitHubClientOptions {
  tokenProvider: () => Promise<string>;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Called on 401 so callers can invalidate cached credentials. */
  onUnauthorized?: (() => void) | undefined;
}

function assertPositiveId(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubIntegrationError(
      "github_config_invalid",
      `GitHub API ${label} is invalid.`,
    );
  }
}

function assertSha(value: string): void {
  if (!/^[0-9a-f]{40}$/iu.test(value)) {
    throw new GitHubIntegrationError(
      "github_config_invalid",
      "GitHub API commit SHA is invalid.",
    );
  }
}

export interface GitHubRequestOptions {
  body?: unknown;
  /** Retry only when the caller established the operation is idempotent. */
  idempotent?: boolean;
  maxRetries?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RETRY_WAIT_MS = 30_000;

function parseRetryAfterMs(headers: Headers, nowMs: number): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null && /^\d+$/u.test(retryAfter.trim())) {
    return Number(retryAfter.trim()) * 1000;
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset !== null && /^\d+$/u.test(reset.trim())) {
    return Math.max(0, Number(reset.trim()) * 1000 - nowMs);
  }
  return null;
}

export function readRateLimit(headers: Headers): GitHubRateLimit {
  const intOrNull = (value: string | null): number | null =>
    value !== null && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : null;
  return {
    limit: intOrNull(headers.get("x-ratelimit-limit")),
    remaining: intOrNull(headers.get("x-ratelimit-remaining")),
    resetEpochSeconds: intOrNull(headers.get("x-ratelimit-reset")),
  };
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined || reader === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new GitHubIntegrationError(
        "github_api_error",
        "GitHub API response exceeded the size limit.",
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
        "github_api_error",
        "GitHub API response exceeded the size limit.",
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class GitHubRestClient {
  readonly #tokenProvider: () => Promise<string>;
  readonly #fetchFn: typeof fetch;
  readonly #sleepFn: (ms: number) => Promise<void>;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #onUnauthorized: (() => void) | undefined;
  rateLimit: GitHubRateLimit | null = null;

  constructor(options: GitHubClientOptions) {
    this.#tokenProvider = options.tokenProvider;
    this.#onUnauthorized = options.onUnauthorized;
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#sleepFn =
      options.sleepFn ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    options: GitHubRequestOptions = {},
  ): Promise<T> {
    if (
      !path.startsWith("/") ||
      path.includes("://") ||
      path.includes("\\")
    ) {
      throw new GitHubIntegrationError(
        "github_config_invalid",
        "GitHub API path is invalid.",
      );
    }
    for (const segment of (path.split("?")[0] ?? path).split("/")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new GitHubIntegrationError(
          "github_config_invalid",
          "GitHub API path is invalid.",
        );
      }
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("\\") ||
        decoded.includes("/") ||
        decoded.includes("?") ||
        decoded.includes("#") ||
        /[\p{Cc}\p{Cf}]/u.test(decoded)
      ) {
        throw new GitHubIntegrationError(
          "github_config_invalid",
          "GitHub API path is invalid.",
        );
      }
    }
    const maxRetries = options.idempotent === true ? (options.maxRetries ?? 2) : 0;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const token = await this.#tokenProvider();
      let response: Response;
      try {
        response = await this.#fetchFn(`${GITHUB_API_BASE}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": GITHUB_API_VERSION,
            "user-agent": "changeimpact-github",
            ...(options.body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          ...(options.body !== undefined
            ? { body: JSON.stringify(options.body) }
            : {}),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (error) {
        const timedOut =
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError");
        if (attempt <= maxRetries) {
          await this.#sleepFn(250 * attempt);
          continue;
        }
        throw new GitHubIntegrationError(
          timedOut ? "github_timeout" : "github_network",
          timedOut
            ? "GitHub API request timed out."
            : "GitHub API request failed.",
        );
      }
      this.rateLimit = readRateLimit(response.headers);
      const retryAfterMs = parseRetryAfterMs(response.headers, Date.now());
      // Primary limit: 429, or 403 with remaining exhausted. Secondary
      // limit: 403 carrying an explicit Retry-After. A bare 403 (even
      // with x-ratelimit-* headers, sent on every response) is NOT a
      // rate limit — classifying it as one mislabels permission errors.
      const hasRetryAfter = response.headers.get("retry-after") !== null;
      const primaryLimited =
        response.status === 429 ||
        (response.status === 403 && this.rateLimit.remaining === 0);
      const secondaryLimited =
        response.status === 403 && hasRetryAfter && !primaryLimited;
      if (primaryLimited || secondaryLimited) {
        if (attempt <= maxRetries) {
          const wait = Math.min(retryAfterMs ?? 1000, MAX_RETRY_WAIT_MS);
          await this.#sleepFn(wait);
          continue;
        }
        throw new GitHubIntegrationError(
          secondaryLimited
            ? "github_secondary_rate_limited"
            : "github_rate_limited",
          "GitHub API rate limit reached.",
          { status: response.status, retryAfterMs },
        );
      }
      if (!response.ok) {
        if (response.status === 401) this.#onUnauthorized?.();
        throw new GitHubIntegrationError(
          response.status === 404
            ? "github_not_found"
            : response.status === 401
              ? "github_auth_failed"
              : response.status === 403
                ? "github_forbidden"
                : "github_api_error",
          "GitHub API request failed.",
          { status: response.status, retryAfterMs },
        );
      }
      const text = await readCapped(response, this.#maxResponseBytes);
      if (text.length === 0) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new GitHubIntegrationError(
          "github_api_error",
          "GitHub API returned an invalid response.",
          { status: response.status },
        );
      }
    }
  }

  /** PR head/base recheck (ADR-034 R-L): current SHAs from the API. */
  async getPullRequestHead(
    repositoryId: number,
    pullNumber: number,
  ): Promise<{ headSha: string; baseSha: string }> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(pullNumber, "pull request number");
    const data = await this.request<unknown>(
      "GET",
      `/repositories/${repositoryId}/pulls/${pullNumber}`,
      { idempotent: true },
    );
    const record = data as {
      head?: { sha?: unknown };
      base?: { sha?: unknown };
    } | null;
    const headSha = record?.head?.sha;
    const baseSha = record?.base?.sha;
    if (
      typeof headSha !== "string" ||
      !/^[0-9a-f]{40}$/iu.test(headSha) ||
      typeof baseSha !== "string" ||
      !/^[0-9a-f]{40}$/iu.test(baseSha)
    ) {
      throw new GitHubIntegrationError(
        "github_api_error",
        "GitHub API returned an invalid pull request response.",
      );
    }
    return { headSha, baseSha };
  }

  async listCheckRuns(
    repositoryId: number,
    headSha: string,
    checkName: string,
  ): Promise<
    Array<{
      id: number;
      externalId: string | null;
      status: string | null;
      annotationsCount: number | null;
    }>
  > {
    assertPositiveId(repositoryId, "repository ID");
    assertSha(headSha);
    const out: Array<{
      id: number;
      externalId: string | null;
      status: string | null;
      annotationsCount: number | null;
    }> = [];
    for (let page = 1; page <= 3; page += 1) {
      const data = await this.request<unknown>(
        "GET",
        `/repositories/${repositoryId}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(checkName)}&per_page=100&page=${page}`,
        { idempotent: true },
      );
      const runs = (data as { check_runs?: unknown } | null)?.check_runs;
      if (!Array.isArray(runs)) {
        throw new GitHubIntegrationError(
          "github_api_error",
          "GitHub API returned an invalid check-runs response.",
        );
      }
      for (const run of runs as Array<Record<string, unknown>>) {
        if (typeof run["id"] === "number") {
          out.push({
            id: run["id"],
            externalId:
              typeof run["external_id"] === "string"
                ? run["external_id"]
                : null,
            status:
              typeof run["status"] === "string" ? run["status"] : null,
            annotationsCount:
              typeof run["annotations_count"] === "number"
                ? run["annotations_count"]
                : null,
          });
        }
      }
      if (runs.length < 100) break;
    }
    return out;
  }

  async createCheckRun(
    repositoryId: number,
    input: {
      name: string;
      headSha: string;
      externalId: string;
      status: "in_progress" | "completed";
      conclusion?: "success" | "failure" | "neutral" | "cancelled" | undefined;
      outputTitle?: string | undefined;
      outputSummary?: string | undefined;
      annotations?: CheckAnnotationInput[] | undefined;
    },
  ): Promise<{ id: number }> {
    assertPositiveId(repositoryId, "repository ID");
    assertSha(input.headSha);
    const data = await this.request<unknown>(
      "POST",
      `/repositories/${repositoryId}/check-runs`,
      {
        body: {
          name: input.name,
          head_sha: input.headSha,
          external_id: input.externalId,
          status: input.status,
          ...(input.conclusion !== undefined
            ? { conclusion: input.conclusion }
            : {}),
          ...(input.outputTitle !== undefined
            ? {
                output: {
                  title: input.outputTitle,
                  summary: input.outputSummary ?? "",
                  ...(input.annotations !== undefined
                    ? { annotations: input.annotations }
                    : {}),
                },
              }
            : {}),
        },
      },
    );
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id !== "number") {
      throw new GitHubIntegrationError(
        "github_api_error",
        "GitHub API returned an invalid check-run response.",
      );
    }
    return { id };
  }

  async listIssueComments(
    repositoryId: number,
    pullNumber: number,
  ): Promise<Array<{ id: number; body: string; authorLogin: string | null }>> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(pullNumber, "pull request number");
    const out: Array<{ id: number; body: string; authorLogin: string | null }> = [];
    // Bounded search (30 pages x 100): persisted-id path is primary;
    // list search is the crash-recovery fallback (ADR-034 A11/F6).
    for (let page = 1; page <= 30; page += 1) {
      const data = await this.request<unknown>(
        "GET",
        `/repositories/${repositoryId}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
        { idempotent: true },
      );
      if (!Array.isArray(data)) {
        throw new GitHubIntegrationError(
          "github_api_error",
          "GitHub API returned an invalid comments response.",
        );
      }
      for (const comment of data as Array<Record<string, unknown>>) {
        if (typeof comment["id"] === "number" && typeof comment["body"] === "string") {
          const user = comment["user"] as { login?: unknown } | null;
          out.push({
            id: comment["id"],
            body: comment["body"],
            authorLogin: typeof user?.login === "string" ? user.login : null,
          });
        }
      }
      if (data.length < 100) break;
    }
    return out;
  }

  async getIssueComment(
    repositoryId: number,
    commentId: number,
  ): Promise<{ id: number; body: string; authorLogin: string | null } | null> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(commentId, "comment ID");
    try {
      const data = await this.request<unknown>(
        "GET",
        `/repositories/${repositoryId}/issues/comments/${commentId}`,
        { idempotent: true },
      );
      const record = data as {
        id?: unknown;
        body?: unknown;
        user?: { login?: unknown } | null;
      } | null;
      if (typeof record?.id !== "number" || typeof record.body !== "string") {
        throw new GitHubIntegrationError(
          "github_api_error",
          "GitHub API returned an invalid comment response.",
        );
      }
      return {
        id: record.id,
        body: record.body,
        authorLogin:
          typeof record.user?.login === "string" ? record.user.login : null,
      };
    } catch (error) {
      if (error instanceof GitHubIntegrationError && error.code === "github_not_found") {
        return null;
      }
      throw error;
    }
  }

  async createIssueComment(
    repositoryId: number,
    pullNumber: number,
    body: string,
  ): Promise<{ id: number }> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(pullNumber, "pull request number");
    const data = await this.request<unknown>(
      "POST",
      `/repositories/${repositoryId}/issues/${pullNumber}/comments`,
      { body: { body } },
    );
    const id = (data as { id?: unknown } | null)?.id;
    if (typeof id !== "number") {
      throw new GitHubIntegrationError(
        "github_api_error",
        "GitHub API returned an invalid comment response.",
      );
    }
    return { id };
  }

  async updateIssueComment(
    repositoryId: number,
    commentId: number,
    body: string,
  ): Promise<void> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(commentId, "comment ID");
    await this.request(
      "PATCH",
      `/repositories/${repositoryId}/issues/comments/${commentId}`,
      { idempotent: true, body: { body } },
    );
  }

  async updateCheckRun(
    repositoryId: number,
    checkId: number,
    input: {
      status: "in_progress" | "completed";
      conclusion?: "success" | "failure" | "neutral" | "cancelled" | undefined;
      outputTitle?: string | undefined;
      outputSummary?: string | undefined;
      annotations?: CheckAnnotationInput[] | undefined;
    },
  ): Promise<void> {
    assertPositiveId(repositoryId, "repository ID");
    assertPositiveId(checkId, "check run ID");
    await this.request(
      "PATCH",
      `/repositories/${repositoryId}/check-runs/${checkId}`,
      {
        // Annotation-carrying updates append annotations and are NOT
        // replay-safe (ADR-034 review F4); plain status/output is.
        idempotent:
          input.annotations === undefined || input.annotations.length === 0,
        body: {
          status: input.status,
          ...(input.conclusion !== undefined
            ? { conclusion: input.conclusion }
            : {}),
          ...(input.outputTitle !== undefined
            ? {
                output: {
                  title: input.outputTitle,
                  summary: input.outputSummary ?? "",
                  ...(input.annotations !== undefined
                    ? { annotations: input.annotations }
                    : {}),
                },
              }
            : {}),
        },
      },
    );
  }
}
