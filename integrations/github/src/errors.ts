/**
 * GitHub integration errors (ADR-034 R-G). Messages are fixed templates:
 * never interpolate tokens, signatures, private keys, or response bodies.
 */
export const GITHUB_ERROR_CODES = [
  "github_config_invalid",
  "github_auth_failed",
  "github_installation_suspended",
  "github_token_invalid",
  "github_rate_limited",
  "github_secondary_rate_limited",
  "github_timeout",
  "github_network",
  "github_api_error",
  "github_not_found",
  "github_forbidden",
] as const;

export type GitHubErrorCode = (typeof GITHUB_ERROR_CODES)[number];

export class GitHubIntegrationError extends Error {
  readonly code: GitHubErrorCode;
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    code: GitHubErrorCode,
    message: string,
    options: { status?: number | null; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = "GitHubIntegrationError";
    this.code = code;
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}
