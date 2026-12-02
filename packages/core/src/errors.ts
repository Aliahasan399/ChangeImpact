export type ErrorCode =
  | "E_USAGE"
  | "E_REPO_NOT_FOUND"
  | "E_REPO_INVALID"
  | "E_PATH_ESCAPE"
  | "E_LIMIT_EXCEEDED"
  | "E_SCAN_ERROR"
  | "E_PROJECT_LOAD"
  | "E_PARSE"
  | "E_ANALYSIS"
  | "E_SCHEMA";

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
