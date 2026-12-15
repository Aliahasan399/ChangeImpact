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

export const AnalysisListQuerySchema = z.strictObject({
  repositoryId: z.string().uuid().optional(),
  status: RunStatusSchema.optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type AnalysisListQuery = z.infer<typeof AnalysisListQuerySchema>;

export const AnalysisListResponseSchema = z.strictObject({
  runs: z.array(RunSummaryResponseSchema),
  nextCursor: z.string().nullable(),
  corruptRunCount: z.number().int().nonnegative(),
});
export type AnalysisListResponse = z.infer<
  typeof AnalysisListResponseSchema
>;

export const FindingListItemSchema = z.strictObject({
  id: z.string().min(1),
  targetType: z.enum(["file", "symbol"]),
  targetId: z.string().min(1),
  targetPath: z.string().min(1),
  classification: z.string().min(1),
  depth: z.number().int().positive(),
  certainty: z.string().min(1),
  confidence: z.number().min(0).max(1),
  seedId: z.string().min(1),
  evidenceRefs: z.array(z.string().min(1)),
  riskScore: z.number().int().min(0).max(100).nullable(),
  riskBand: z.enum(["low", "medium", "high", "critical"]).nullable(),
});
export type FindingListItem = z.infer<typeof FindingListItemSchema>;

export const FindingsQuerySchema = z.strictObject({
  band: z.enum(["low", "medium", "high", "critical"]).optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  classification: z.string().min(1).max(64).optional(),
  kind: z.string().min(1).max(64).optional(),
  certainty: z.enum(["confirmed", "probable", "inferred", "unknown"]).optional(),
  minConfidence: z.coerce.number().min(0).max(1).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type FindingsQuery = z.infer<typeof FindingsQuerySchema>;

export const FindingsPageSchema = z.strictObject({
  findings: z.array(FindingListItemSchema),
  nextCursor: z.string().nullable(),
  total: z.number().int().nonnegative(),
});
export type FindingsPage = z.infer<typeof FindingsPageSchema>;

export const EvidenceDetailSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.string().min(1),
  filePath: z.string().min(1),
  edgeId: z.string().min(1),
  certainty: z.string().min(1),
  confidence: z.number().min(0).max(1),
  spanStart: z.number().int().nonnegative().optional(),
  spanEnd: z.number().int().nonnegative().optional(),
  specifier: z.string().min(1).optional(),
});
export type EvidenceDetail = z.infer<typeof EvidenceDetailSchema>;

export const GraphQuerySchema = z.strictObject({
  rootId: z.string().min(1).max(1024),
  depth: z.coerce.number().int().min(0).max(4).optional(),
  nodeLimit: z.coerce.number().int().min(1).max(500).optional(),
  edgeLimit: z.coerce.number().int().min(1).max(1000).optional(),
});
export type GraphQuery = z.infer<typeof GraphQuerySchema>;

export const GraphNodeSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["finding", "evidence", "file", "seed", "target"]),
  label: z.string().min(1).max(512),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type GraphNode = z.infer<typeof GraphNodeSchema>;

export const GraphEdgeSchema = z.strictObject({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  kind: z.string().min(1),
  certainty: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const GraphProjectionResponseSchema = z.strictObject({
  kind: z.literal("finding-evidence-projection"),
  runId: z.string().uuid(),
  rootId: z.string().min(1),
  requestedRootId: z.string().min(1),
  depth: z.number().int().min(0).max(4),
  truncated: z.boolean(),
  omittedNodes: z.number().int().nonnegative(),
  omittedEdges: z.number().int().nonnegative(),
  nodes: z.array(GraphNodeSchema).max(500),
  edges: z.array(GraphEdgeSchema).max(1000),
});
export type GraphProjectionResponse = z.infer<
  typeof GraphProjectionResponseSchema
>;

export const FindingDetailResponseSchema = z.strictObject({
  finding: FindingListItemSchema,
  riskAssessment: z
    .strictObject({
      id: z.string().min(1),
      score: z.number().int().min(0).max(100),
      band: z.enum(["low", "medium", "high", "critical"]),
      modelVersion: z.string().min(1),
      mode: z.enum(["full", "reduced"]),
      factors: z.array(
        z.strictObject({
          id: z.string().min(1),
          rawValue: z.number(),
          normalized: z.number().min(0).max(1),
          weight: z.number().min(0).max(1),
          contribution: z.number().min(0).max(1),
          evidenceIds: z.array(z.string().min(1)),
        }),
      ),
    })
    .nullable(),
  recommendations: z.array(
    z.strictObject({
      id: z.string().min(1),
      testPath: z.string().min(1),
      tier: z.union([z.literal(1), z.literal(2), z.literal(4)]),
      certainty: z.string().min(1),
      confidence: z.number().min(0).max(1),
      basis: z.string().min(1),
    }),
  ),
  testGaps: z.array(
    z.strictObject({
      id: z.string().min(1),
      reason: z.string().min(1),
      coverageState: z.string().min(1),
    }),
  ),
  coverageObservation: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("symbol"),
      symbolId: z.string().min(1),
      path: z.string().min(1),
      fraction: z.number().min(0).max(1).nullable(),
      state: z.string().min(1),
      provenance: z.literal("runtime-observed"),
    }),
    z.strictObject({
      kind: z.literal("file"),
      path: z.string().min(1),
      format: z.enum(["istanbul", "v8"]),
      stale: z.boolean(),
      fraction: z.number().min(0).max(1).nullable(),
    }),
  ]).nullable(),
  evidencePath: z.array(
    z.strictObject({
      position: z.number().int().nonnegative(),
      evidenceId: z.string().min(1),
      evidence: EvidenceDetailSchema.nullable(),
    }),
  ),
  linkedGaps: z.array(
    z.strictObject({
      code: z.string().min(1),
      detail: z.string(),
      count: z.number().int().nonnegative(),
      filePath: z.string().min(1).optional(),
    }),
  ),
});
export type FindingDetailResponse = z.infer<
  typeof FindingDetailResponseSchema
>;

const HEX64_ID = z.string().regex(/^[a-f0-9]{64}$/u);

export const AiConsentStatusQuerySchema = z.strictObject({
  repositoryId: HEX64_ID,
});
export type AiConsentStatusQuery = z.infer<
  typeof AiConsentStatusQuerySchema
>;

export const AiConsentGrantRequestSchema = z.strictObject({
  repositoryId: HEX64_ID,
  retentionAcknowledged: z.literal(true),
});
export type AiConsentGrantRequest = z.infer<
  typeof AiConsentGrantRequestSchema
>;

export const AiConsentRevokeQuerySchema = z.strictObject({
  repositoryId: HEX64_ID,
});
export type AiConsentRevokeQuery = z.infer<
  typeof AiConsentRevokeQuerySchema
>;

export const AiPublicIdentitySchema = z.strictObject({
  providerKind: z.enum(["remote", "local"]),
  providerId: z.string().min(1),
  endpointIdentity: z.string().min(1),
  modelId: z.string().min(1),
  promptVersion: z.string().min(1),
  maxPayloadBytes: z.number().int().min(1024).max(65536),
});
export type AiPublicIdentity = z.infer<typeof AiPublicIdentitySchema>;

export const AiConsentRecordSummarySchema = z.strictObject({
  repositoryId: HEX64_ID,
  policyVersion: z.string().min(1),
  providerKind: z.enum(["remote", "local"]),
  providerId: z.string().min(1),
  endpointIdentity: z.string().min(1),
  modelId: z.string().min(1),
  promptVersion: z.string().min(1),
  maxPayloadBytes: z.number().int().min(1024).max(65536),
  retentionAcknowledged: z.boolean(),
  grantedAt: z.string().min(1),
  revokedAt: z.string().min(1).nullable(),
});
export type AiConsentRecordSummary = z.infer<
  typeof AiConsentRecordSummarySchema
>;

export const AiConsentStatusResponseSchema = z.strictObject({
  repositoryId: HEX64_ID,
  featuresEnabled: z.boolean(),
  workspaceAllowed: z.boolean(),
  configured: z.boolean(),
  identity: AiPublicIdentitySchema.nullable(),
  granted: z.boolean(),
  reason: z.string().min(1).nullable(),
  record: AiConsentRecordSummarySchema.nullable(),
});
export type AiConsentStatusResponse = z.infer<
  typeof AiConsentStatusResponseSchema
>;

export const AiExplanationRequestSchema = z.strictObject({
  findingId: z.string().min(1).max(1024),
});
export type AiExplanationRequest = z.infer<
  typeof AiExplanationRequestSchema
>;

/**
 * Server AI explanation artifact (P6-6): mirrors the Phase-5 producer
 * schema in @changeimpact/ai and is the wire contract for
 * POST /v1/analyses/:runId/explanations. Artifacts stay separate from
 * report hashes and never mutate stored reports.
 */
export const AiExplanationArtifactSchema = z.strictObject({
  schemaVersion: z.string().min(1),
  report: z.strictObject({
    analysisId: HEX64_ID,
    reportSchemaVersion: z.enum(["1.0", "1.1"]),
  }),
  findingId: z.string().min(1),
  status: z.enum(["ai-generated", "deterministic-fallback"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  promptVersion: z.string().min(1),
  summary: z.string().min(1).max(1000),
  mechanism: z.string().min(1).max(2000),
  riskRationale: z.string().min(1).max(1000),
  caveats: z.array(z.string().min(1).max(200)).max(5),
  claims: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(500),
        evidenceIds: z.array(z.string().min(1)).min(1).max(5),
      }),
    )
    .min(1)
    .max(10),
  citations: z.array(
    z.strictObject({
      evidenceId: z.string().min(1),
      purpose: z.literal("claim"),
    }),
  ),
});
export type AiExplanationArtifact = z.infer<
  typeof AiExplanationArtifactSchema
>;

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
