export const ERROR_CODES = [
  "E_USAGE",
  "E_REPO_NOT_FOUND",
  "E_REPO_INVALID",
  "E_PATH_ESCAPE",
  "E_LIMIT_EXCEEDED",
  "E_SCAN_ERROR",
  "E_PROJECT_LOAD",
  "E_PARSE",
  "E_ANALYSIS",
  "E_SCHEMA",
  "E_GIT",
  "E_GIT_TIMEOUT",
  "E_GIT_UNMERGED",
  "E_GIT_UNSUPPORTED",
  "E_GIT_NOT_FOUND",
  "E_GIT_WORKTREE_CHANGED",
  "E_BASE_NOT_FOUND",
  "E_HEAD_NOT_FOUND",
  "E_GIT_MERGE_BASE_NOT_FOUND",
  "E_GIT_MERGE_BASE_AMBIGUOUS",
  "E_COVERAGE_INVALID",
  "E_COVERAGE_UNSUPPORTED",
  // Phase 5 AI layer (ADR-032). Messages for these codes are fixed
  // templates in @changeimpact/ai and never carry secrets/payloads.
  "E_AI_DISABLED",
  "E_AI_CONSENT_REQUIRED",
  "E_AI_PROVIDER_CONFIG",
  "E_AI_PROVIDER_UNSUPPORTED",
  "E_AI_ENDPOINT_REJECTED",
  "E_AI_NETWORK",
  "E_AI_TIMEOUT",
  "E_AI_ABORTED",
  "E_AI_RESPONSE_INVALID",
  "E_AI_RESPONSE_TOO_LARGE",
  "E_AI_PAYLOAD_LIMIT",
  "E_AI_PAYLOAD_INVALID",
  "E_AI_CITATION_INVALID",
  "E_AI_POLICY_UNVERIFIED",
  // Phase 7 CLI configuration (ADR-034 R-A/R-D).
  "E_CONFIG_INVALID",
  "E_CONFIG_UNSUPPORTED",
  "E_NO_NETWORK",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorDetails = Readonly<Record<string, unknown>>;

export class ChangeImpactError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetails;

  constructor(code: ErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = "ChangeImpactError";
    this.code = code;
    this.details = details;
  }
}

export function isChangeImpactError(
  error: unknown,
): error is ChangeImpactError {
  return error instanceof ChangeImpactError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
