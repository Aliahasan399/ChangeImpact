import { z } from "zod";

/**
 * Shared API contracts (ADR-033 R-K): pure Zod schemas + types only.
 * No node:crypto / node:fs here — cursor signing lives in apps/api, and
 * browser client components import types from this subpath only.
 */

export const TOKEN_SCOPES = [
  "repo:read",
  "analysis:run",
  "report:read",
  "ai:invoke",
  "admin",
] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const TokenScopeSchema = z.enum(TOKEN_SCOPES);

export const PROBLEM_CODES = [
  "unauthorized",
  "forbidden",
  "not_found",
  "validation_failed",
  "repository_invalid",
  "conflict",
  "rate_limited",
  "ai_disabled",
  "ai_consent_required",
  "ai_not_configured",
  "sse_capacity",
  "internal",
] as const;
export type ProblemCode = (typeof PROBLEM_CODES)[number];

export const ProblemDetailsSchema = z.strictObject({
  type: z.string().min(1),
  title: z.string().min(1),
  status: z.number().int().min(400).max(599),
  detail: z.string().min(1),
  instance: z.string().min(1),
  code: z.enum(PROBLEM_CODES),
  errors: z
    .array(
      z.strictObject({
        path: z.string(),
        message: z.string().min(1),
      }),
    )
    .optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

export const HealthResponseSchema = z.strictObject({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ReadyResponseSchema = z.strictObject({
  status: z.literal("ready"),
});
export type ReadyResponse = z.infer<typeof ReadyResponseSchema>;

export const AuthMeResponseSchema = z.strictObject({
  tokenId: z.string().uuid(),
  workspaceId: z.string().min(1),
  scopes: z.array(TokenScopeSchema),
  expiresAt: z.string().nullable(),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const RepositoryRegisterRequestSchema = z.strictObject({
  path: z.string().min(1).max(4096),
});
export type RepositoryRegisterRequest = z.infer<
  typeof RepositoryRegisterRequestSchema
>;

/**
 * Public repository representation. Deliberately has NO filesystem path:
 * `gitRepositoryId` is the one-way config identity digest, `id` is the
 * opaque API record id (ADR-033 R-C naming).
 */
export const RepositoryResponseSchema = z.strictObject({
  id: z.string().uuid(),
  gitRepositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
  displayName: z.string().min(1).max(128),
  createdAt: z.string().min(1),
});
export type RepositoryResponse = z.infer<
  typeof RepositoryResponseSchema
>;

export const RepositoryListResponseSchema = z.strictObject({
  repositories: z.array(RepositoryResponseSchema),
});
export type RepositoryListResponse = z.infer<
  typeof RepositoryListResponseSchema
>;
