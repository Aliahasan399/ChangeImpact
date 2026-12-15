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

export const RUN_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RunStatusSchema = z.enum(RUN_STATUSES);

export const AnalysisCreateRequestSchema = z
  .strictObject({
    repositoryId: z.string().uuid(),
    base: z.string().min(1).max(512),
    head: z.string().min(1).max(512).optional(),
    worktree: z.boolean().optional(),
    comparison: z.enum(["merge-base", "direct"]).optional(),
    includeUntracked: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.worktree === true && value.head !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["head"],
        message: "head and worktree are mutually exclusive",
      });
    }
  });
export type AnalysisCreateRequest = z.infer<
  typeof AnalysisCreateRequestSchema
>;

export const RunSummaryCountsSchema = z.strictObject({
  findingCount: z.number().int().nonnegative(),
  evidenceCount: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  recommendationCount: z.number().int().nonnegative(),
  testGapCount: z.number().int().nonnegative(),
  riskAssessmentCount: z.number().int().nonnegative(),
});
export type RunSummaryCounts = z.infer<typeof RunSummaryCountsSchema>;

export const RunSummaryResponseSchema = z.strictObject({
  id: z.string().uuid(),
  repositoryId: z.string().uuid(),
  gitRepositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
  status: RunStatusSchema,
  base: z.string().min(1),
  head: z.string().min(1).nullable(),
  worktree: z.boolean(),
  comparison: z.enum(["merge-base", "direct"]),
  includeUntracked: z.boolean(),
  createdAt: z.string().min(1),
  startedAt: z.string().min(1).nullable(),
  completedAt: z.string().min(1).nullable(),
  analysisId: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  errorCode: z.string().min(1).nullable(),
  partial: z.boolean().nullable(),
  summary: RunSummaryCountsSchema.nullable(),
});
export type RunSummaryResponse = z.infer<typeof RunSummaryResponseSchema>;

export const SSE_EVENT_TYPES = ["stage", "progress", "done", "error"] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

export const SseEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  runId: z.string().uuid(),
  type: z.enum(SSE_EVENT_TYPES),
  timestamp: z.string().min(1),
  stage: z.string().min(1).optional(),
  stageIndex: z.number().int().nonnegative().optional(),
  stageCount: z.number().int().positive().optional(),
  code: z.string().min(1).optional(),
});
export type SseEvent = z.infer<typeof SseEventSchema>;
