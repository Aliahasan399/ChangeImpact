import {
  ChangeImpactError,
  type ErrorCode,
  type ErrorDetails,
} from "@changeimpact/core";

/**
 * Build an AI-layer error. Messages passed here must be fixed templates:
 * never interpolate API keys, headers, prompts, payloads, provider bodies,
 * or absolute paths (ADR-032 items 2/3/9).
 */
export function aiError(
  code: ErrorCode,
  message: string,
  details: ErrorDetails = {},
): ChangeImpactError {
  return new ChangeImpactError(code, message, details);
}
