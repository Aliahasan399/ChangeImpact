import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  AnalysisCreateRequestSchema,
  AnalysisListQuerySchema,
  AnalysisListResponseSchema,
  AiConsentGrantRequestSchema,
  AiConsentRevokeQuerySchema,
  AiConsentStatusQuerySchema,
  AiConsentStatusResponseSchema,
  AiExplanationArtifactSchema,
  AiExplanationRequestSchema,
  AuthMeResponseSchema,
  EvidenceDetailSchema,
  FindingDetailResponseSchema,
  FindingsPageSchema,
  FindingsQuerySchema,
  GraphProjectionResponseSchema,
  GraphQuerySchema,
  HealthResponseSchema,
  ReadyResponseSchema,
  RepositoryListResponseSchema,
  RepositoryRegisterRequestSchema,
  RepositoryResponseSchema,
  RunSummaryResponseSchema,
  type AiConsentStatusResponse,
  type GraphEdge,
  type GraphNode,
  type RunSummaryResponse,
  type TokenScope,
} from "@changeimpact/core/api";
import {
  EXPLAIN_PROMPT_VERSION,
  ProviderConfigSchema,
  checkConsent,
  createOpenAiCompatibleProvider,
  explainFindingWithProvider,
  grantConsent,
  loadConsentStore,
  revokeConsent,
  validateConsent,
  type ConsentExpectation,
  type ExplanationProvider,
} from "@changeimpact/ai";
import { isChangeImpactError, resolveScanConfig } from "@changeimpact/core";
import {
  classifyWebhookDelivery,
  isValidDeliveryId,
  verifyWebhookSignature,
  WebhookPayloadError,
} from "@changeimpact/github";
import {
  parseChangeReport,
  parseImpactReport,
  renderImpactHtml,
  renderMarkdownReport,
  stableStringify,
  stringifyImpactReport,
  type ImpactReport,
} from "@changeimpact/report";
import { z } from "zod";
import {
  discoverRepositoryLayout,
  resolveRepositoryIdentity,
} from "@changeimpact/git-intel";
import {
  GitHubBindingSchema,
  ServerStoreError,
  canonicalKeyFor,
  displayNameForPath,
  type RepositoryRecord,
  type ServerStore,
  type RunRecord,
  type SseEventRecord,
} from "@changeimpact/server-store";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { AnalysisService } from "./analysis-service.js";
import { buildEffectiveConfig, GitHubDispatcher } from "./github-dispatcher.js";
import {
  createAuditEmitter,
  createLogger,
  createMetrics,
  metricsAuthorized,
  routeTemplate,
  statusClass,
} from "@changeimpact/observability";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  FixedWindowRateLimiter,
  authenticate,
  bearerToken,
  rateLimited,
  requireScopes,
} from "./auth.js";
import { resolveServerAi, type ApiAiConfig, type ApiConfig } from "./config.js";
import {
  sendProblem,
  unauthorized,
  validationFailed,
} from "./problem.js";

export interface BuildAppOptions {
  store: ServerStore;
  config: ApiConfig;
  /** Structured audit sink (token ids only — never secrets). */
  audit?: (event: Record<string, unknown>) => void;
  analysisService?: AnalysisService;
  /**
   * Test seam (mirrors the CLI): when present, must present the exact
   * server-configured consent identity or explanation requests fail
   * closed with ai_not_configured. Never settable via HTTP.
   */
  aiProviderOverride?: ExplanationProvider;
  /** Test seam: fetch implementation for GitHub API calls (P7-3). */
  githubFetchFn?: typeof fetch;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toRunSummary(record: RunRecord): RunSummaryResponse {
  return RunSummaryResponseSchema.parse({
    id: record.id,
    repositoryId: record.apiRepositoryId,
    gitRepositoryId: record.gitRepositoryId,
    status: record.status,
    base: record.base,
    head: record.head,
    worktree: record.worktree,
    comparison: record.comparison,
    includeUntracked: record.includeUntracked,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    analysisId: record.analysisId,
    errorCode: record.errorCode,
    partial: record.partial,
    summary: record.summary,
    cancelRequestedAt: record.cancelRequestedAt ?? null,
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

type FindingDetailCoverage =
  | {
      kind: "symbol";
      symbolId: string;
      path: string;
      fraction: number | null;
      state: string;
      provenance: "runtime-observed";
    }
  | {
      kind: "file";
      path: string;
      format: "istanbul" | "v8";
      stale: boolean;
      fraction: number | null;
    };

function assessmentsOf(assessment: {
  id: string;
  score: number;
  band: "low" | "medium" | "high" | "critical";
  modelVersion: string;
  mode: "full" | "reduced";
  factors: Array<{
    id: string;
    rawValue: number;
    normalized: number;
    weight: number;
    contribution: number;
    evidenceIds: string[];
  }>;
}) {
  return {
    id: assessment.id,
    score: assessment.score,
    band: assessment.band,
    modelVersion: assessment.modelVersion,
    mode: assessment.mode,
    factors: assessment.factors.map((factor) => ({
      id: factor.id,
      rawValue: factor.rawValue,
      normalized: factor.normalized,
      weight: factor.weight,
      contribution: factor.contribution,
      evidenceIds: [...factor.evidenceIds],
    })),
  };
}

function truncateLabel(value: string): string {
  // Bound by UTF-16 length (schema max) without splitting surrogates.
  let out = "";
  for (const char of value) {
    if (out.length + char.length > 512) break;
    out += char;
  }
  return out;
}

function seedOrTargetLabel(id: string): string {
  let result: string;
  if (id.startsWith("symbol:")) {
    const rest = id.slice("symbol:".length);
    const at = rest.indexOf("@");
    result = at > 0 ? rest.slice(0, at) : rest;
  } else if (id.startsWith("file:")) {
    result = id.slice("file:".length);
  } else {
    result = id;
  }
  const truncated = truncateLabel(result);
  return truncated.length > 0 ? truncated : truncateLabel(id);
}

/**
 * Bounded finding/evidence projection (ADR-033 R-G): BFS over the
 * report-backed bipartite graph (findings, evidence rows, files, seeds,
 * targets) with deterministic neighbour order and inclusion-time caps.
 */
function projectGraph(
  impact: ImpactReport,
  requestedRootId: string,
  depth: number,
  nodeLimit: number,
  edgeLimit: number,
): {
  rootId: string;
  truncated: boolean;
  omittedNodes: number;
  omittedEdges: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
} | null {
  const nodes = new Map<string, GraphNode>();
  const adjacency = new Map<string, { neighbor: string; edge: GraphEdge }[]>();
  const edgeKeys = new Set<string>();
  const evidenceById = new Map(impact.evidence.map((row) => [row.id, row]));
  const assessments = new Map<string, { score: number; band: string }>();
  if (impact.schemaVersion === "1.1") {
    for (const assessment of impact.riskAssessments) {
      assessments.set(assessment.findingId, {
        score: assessment.score,
        band: assessment.band,
      });
    }
  }
  const addNode = (node: GraphNode): void => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  const addEdge = (edge: GraphEdge): void => {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    for (const [from, neighbor] of [
      [edge.from, edge.to],
      [edge.to, edge.from],
    ] as const) {
      const list = adjacency.get(from) ?? [];
      list.push({ neighbor, edge });
      adjacency.set(from, list);
    }
  };

  const sortedFindings = [...impact.findings].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (const finding of sortedFindings) {
    const risk = assessments.get(finding.id);
    const findingNodeId = `finding:${finding.id}`;
    addNode({
      id: findingNodeId,
      kind: "finding",
      label: truncateLabel(finding.targetPath),
      data: {
        findingId: finding.id,
        targetId: finding.targetId,
        classification: finding.classification,
        certainty: finding.certainty,
        confidence: finding.confidence,
        riskScore: risk?.score ?? null,
        riskBand: risk?.band ?? null,
      },
    });
    const seedNodeId = `seed:${finding.seedId}`;
    addNode({
      id: seedNodeId,
      kind: "seed",
      label: seedOrTargetLabel(finding.seedId),
      data: { seedId: finding.seedId },
    });
    addEdge({
      id: `${findingNodeId}->${seedNodeId}#seed`,
      from: findingNodeId,
      to: seedNodeId,
      kind: "seed",
    });
    const targetNodeId = `target:${finding.targetId}`;
    addNode({
      id: targetNodeId,
      kind: "target",
      label: seedOrTargetLabel(finding.targetId),
      data: { targetId: finding.targetId, targetPath: finding.targetPath },
    });
    addEdge({
      id: `${findingNodeId}->${targetNodeId}#target`,
      from: findingNodeId,
      to: targetNodeId,
      kind: "target",
    });
    for (const ref of finding.evidenceRefs) {
      const row = evidenceById.get(ref);
      const evidenceNodeId = `evidence:${ref}`;
      addNode({
        id: evidenceNodeId,
        kind: "evidence",
        label: truncateLabel(row?.filePath ?? ref),
        data: {
          evidenceId: ref,
          ...(row !== undefined
            ? {
                evidenceKind: row.kind,
                certainty: row.certainty,
                confidence: row.confidence,
                missing: false,
              }
            : { missing: true }),
        },
      });
      addEdge({
        id: `${findingNodeId}->${evidenceNodeId}#evidence-ref`,
        from: findingNodeId,
        to: evidenceNodeId,
        kind: "evidence-ref",
        ...(row !== undefined
          ? { certainty: row.certainty, confidence: row.confidence }
          : {}),
      });
      if (row !== undefined) {
        const fileNodeId = `file:${row.filePath}`;
        addNode({
          id: fileNodeId,
          kind: "file",
          label: truncateLabel(row.filePath),
          data: { path: row.filePath },
        });
        addEdge({
          id: `${evidenceNodeId}->${fileNodeId}#evidence-file`,
          from: evidenceNodeId,
          to: fileNodeId,
          kind: "evidence-file",
          certainty: row.certainty,
          confidence: row.confidence,
        });
      }
    }
  }

  let rootId: string | undefined;
  if (sortedFindings.some((finding) => finding.id === requestedRootId)) {
    rootId = `finding:${requestedRootId}`;
  } else if (
    sortedFindings.some((finding) => finding.targetId === requestedRootId)
  ) {
    rootId = `target:${requestedRootId}`;
  } else if (
    sortedFindings.some((finding) => finding.targetPath === requestedRootId)
  ) {
    // Bare target paths resolve even when no evidence row uses the path
    // as its file (L3); lookup-only against report strings, never disk.
    const owner = sortedFindings.find(
      (finding) => finding.targetPath === requestedRootId,
    );
    rootId = owner === undefined ? undefined : `target:${owner.targetId}`;
  } else if (nodes.has(`file:${requestedRootId}`)) {
    rootId = `file:${requestedRootId}`;
  }
  if (rootId === undefined) return null;

  const included = new Set<string>([rootId]);
  const queue: { id: string; depth: number }[] = [{ id: rootId, depth: 0 }];
  const omittedIds = new Set<string>();
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (current === undefined || current.depth >= depth) continue;
    for (const { neighbor } of adjacency.get(current.id) ?? []) {
      if (included.has(neighbor)) continue;
      if (included.size >= nodeLimit) {
        omittedIds.add(neighbor);
        continue;
      }
      included.add(neighbor);
      queue.push({ id: neighbor, depth: current.depth + 1 });
    }
  }
  const omittedNodes = omittedIds.size;
  const normalized: GraphEdge[] = [];
  const seenEdges = new Set<string>();
  for (const nodeId of included) {
    for (const { edge } of adjacency.get(nodeId) ?? []) {
      if (!included.has(edge.from) || !included.has(edge.to)) continue;
      if (seenEdges.has(edge.id)) continue;
      seenEdges.add(edge.id);
      normalized.push(edge);
    }
  }
  const truncatedEdges = normalized.slice(0, edgeLimit);
  const omittedEdges = normalized.length - truncatedEdges.length;
  return {
    rootId,
    truncated: omittedNodes > 0 || omittedEdges > 0,
    omittedNodes,
    omittedEdges,
    nodes: [...included].map((id) => nodes.get(id) as GraphNode),
    edges: truncatedEdges,
  };
}

/** Security-relevant audit events dual-written to PostgreSQL (A12). */
const SECURITY_AUDIT_EVENTS = new Set<string>([
  "auth.failure",
  "auth.webhook_failure",
  "token.created",
  "token.revoked",
  "ai.consent.granted",
  "ai.consent.revoked",
  "github.binding.created",
  "github.binding.deleted",
  "github.publish_failed",
  "analysis.retry_manual",
]);

async function canonicalizePath(target: string): Promise<string> {
  const absolute = path.resolve(target);
  try {
    return await fs.realpath(absolute);
  } catch {
    let current = absolute;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      try {
        const realParent = await fs.realpath(parent);
        return path.join(realParent, path.relative(parent, absolute));
      } catch {
        current = parent;
      }
    }
  }
}

async function isInsideDir(candidate: string, root: string): Promise<boolean> {
  const [resolved, canonicalRoot] = await Promise.all([
    canonicalizePath(candidate),
    canonicalizePath(root),
  ]);
  const relative = path.relative(canonicalRoot, resolved);
  return (
    relative === "" ||
    !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
  );
}

/** JSON body depth guard (ADR-033 §3: depth ≤ 20). */
function bodyExceedsDepth(value: unknown, maxDepth: number): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) return false;
    if (item.depth > maxDepth) return true;
    if (Array.isArray(item.value)) {
      for (const entry of item.value) {
        stack.push({ value: entry, depth: item.depth + 1 });
      }
    } else if (typeof item.value === "object" && item.value !== null) {
      for (const entry of Object.values(item.value)) {
        stack.push({ value: entry, depth: item.depth + 1 });
      }
    }
  }
  return false;
}

function toRepositoryResponse(record: RepositoryRecord) {
  return RepositoryResponseSchema.parse({
    id: record.id,
    gitRepositoryId: record.gitRepositoryId,
    displayName: record.displayName,
    createdAt: record.createdAt,
  });
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { store, config } = options;
  // Request correlation (R-F): each request gets a server-generated
  // id surfaced as x-request-id and attached to audit lines
  // (requestId → runId/deliveryId → job/worker correlation).
  const requestContext = new AsyncLocalStorage<{ requestId: string }>();
  const logger = createLogger({ name: "api" });
  const metrics = createMetrics("api");
  const baseAudit =
    options.audit ?? createAuditEmitter(logger);
  // Dual-sink audit (A12): security-relevant events go to the
  // queryable AuditEvent table in PostgreSQL as well as Pino stdout.
  // Field extraction is explicit — never copies arbitrary payloads.
  const audit = (event: Record<string, unknown>): void => {
    const requestId = requestContext.getStore()?.requestId;
    const enriched =
      requestId !== undefined ? { ...event, requestId } : event;
    baseAudit(enriched);
    const name = typeof event["event"] === "string" ? event["event"] : "";
    if (
      SECURITY_AUDIT_EVENTS.has(name) &&
      typeof store.recordAuditEvent === "function"
    ) {
      void store
        .recordAuditEvent({
          event: name,
          workspaceId:
            typeof event["workspaceId"] === "string"
              ? event["workspaceId"]
              : null,
          tokenId:
            typeof event["tokenId"] === "string"
              ? event["tokenId"]
              : null,
          actor: "api",
          subjectId:
            typeof event["runId"] === "string"
              ? event["runId"]
              : typeof event["deliveryId"] === "string"
                ? event["deliveryId"]
                : typeof event["toRunId"] === "string"
                  ? event["toRunId"]
                  : typeof event["fromRunId"] === "string"
                    ? event["fromRunId"]
                    : typeof event["githubRepositoryId"] === "number"
                      ? String(event["githubRepositoryId"])
                      : typeof event["repositoryId"] === "string"
                        ? event["repositoryId"]
                        : null,
          ...(() => {
            const data: Record<string, unknown> = {};
            for (const key of ["code", "attempts", "final", "surface"]) {
              if (event[key] !== undefined) data[key] = event[key];
            }
            if (requestId !== undefined) data["requestId"] = requestId;
            return Object.keys(data).length > 0 ? { data } : {};
          })(),
        })
        .catch(() => {
          // F12: dual-sink failures are visible (counter + pino).
          metrics.errors.inc({ category: "audit_sink_failed" });
          logger.warn({ event: "audit.sink_failed" }, "audit dual-sink failed");
        });
    }
  };
  const analysisService =
    options.analysisService ??
    new AnalysisService(store, config.maxConcurrentAnalyses, audit, {
      queueMode: config.storage === "postgres",
    });
  const pollSubscribers = new Map<string, number>();
  const limiter = new FixedWindowRateLimiter();
  const webhookLimiter = new FixedWindowRateLimiter();
  const app = Fastify({ bodyLimit: 1024 * 1024, logger: false });
  const githubDispatcher =
    config.github !== undefined
      ? new GitHubDispatcher(store, analysisService, config.github, audit, {
          maxConcurrent: config.maxConcurrentAnalyses,
          ...(options.githubFetchFn !== undefined
            ? { fetchFn: options.githubFetchFn }
            : {}),
        })
      : undefined;
  if (githubDispatcher !== undefined) {
    (app as unknown as { decorate(name: string, value: unknown): void }).decorate(
      "githubDispatcher",
      githubDispatcher,
    );
    app.addHook("onClose", async () => {
      githubDispatcher.stop();
    });
  }

  // CORS allowlist + security headers (ADR-033 §3). Never wildcard.
  // Low-cardinality HTTP metrics (A11): route templates only, never
  // raw URLs; recorded for every response including 4xx/5xx.
  app.addHook("onRequest", (request, reply, done) => {
    const requestId = randomUUID();
    reply.header("x-request-id", requestId);
    requestContext.run({ requestId }, done);
  });
  app.addHook("onResponse", async (request, reply) => {
    const route = routeTemplate(request.routeOptions?.url ?? undefined);
    const method = request.method;
    metrics.httpRequests.inc({
      method,
      route,
      status_class: statusClass(reply.statusCode),
    });
    metrics.httpDuration.observe(
      { method, route },
      reply.elapsedTime / 1000,
    );
    if (reply.statusCode >= 500) {
      metrics.errors.inc({ category: "http_5xx" });
    }
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    reply.header(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'",
    );
    // Webhook bucket runs before body parsing for EVERY method on the
    // exact path (review A/LOW-4): non-POST floods must not bypass it.
    const rawPath = request.url.split("?")[0] ?? request.url;
    if (rawPath === "/v1/github/webhook") {
      const retryAfter = webhookLimiter.check(
        `github-webhook:${request.ip}`,
        300,
      );
      if (retryAfter !== null) {
        rateLimited(reply, retryAfter);
        return;
      }
    }
    const origin = request.headers.origin;
    const allowed =
      origin !== undefined && config.corsOrigins.includes(origin);
    if (allowed) {
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "Origin");
      reply.header("access-control-allow-credentials", "true");
    }
    if (request.method === "OPTIONS") {
      if (allowed) {
        reply.header(
          "access-control-allow-methods",
          "GET,POST,DELETE,OPTIONS",
        );
        reply.header(
          "access-control-allow-headers",
          "authorization,content-type,idempotency-key,last-event-id,x-changeimpact-request",
        );
        reply.header("access-control-max-age", "600");
      }
      reply.status(204).send();
      return;
    }
    // Unauthenticated flood guard per IP (health exempt). The GitHub
    // webhook route is exempt (ADR-034 A4): it has its own per-IP bucket
    // and HMAC authentication — GitHub egress IPs are shared.
    const requestPath = request.url.split("?")[0] ?? request.url;
    if (
      bearerToken(request) === null &&
      request.url.startsWith("/v1/") &&
      requestPath !== "/v1/github/webhook"
    ) {
      const retry = limiter.check(
        `ip:${request.ip}`,
        config.rateLimits.unauthenticatedPerMinute,
      );
      if (retry !== null) rateLimited(reply, retry);
    }
  });

  app.addHook("preValidation", async (request, reply) => {
    // Webhook bodies are raw bytes until HMAC verification (ADR-034 A4);
    // depth-walking a Buffer would also be meaningless work per request.
    const requestPath = request.url.split("?")[0] ?? request.url;
    if (requestPath === "/v1/github/webhook") return;
    if (
      request.body !== undefined &&
      bodyExceedsDepth(request.body, 20)
    ) {
      validationFailed(reply, "Request body nesting exceeds the limit.");
    }
  });

  const authGuard = (
    ...scopes: TokenScope[]
  ) => [
    authenticate(async (raw, request) => {
      let principal: Awaited<ReturnType<typeof store.verifyToken>>;
      try {
        principal = await store.verifyToken(raw);
      } catch (error) {
        // Corrupt store is a server fault (500), not a credential failure.
        if (error instanceof ServerStoreError) throw error;
        principal = null;
      }
      if (principal === null) {
        // Charge the unauthenticated IP bucket (MEDIUM-1): bogus-token
        // floods must not bypass the 60/min guard.
        const ipRetry = limiter.check(
          `ip:${request.ip}`,
          config.rateLimits.unauthenticatedPerMinute,
        );
        if (ipRetry !== null) {
          throw Object.assign(new Error("rate-limited"), {
            retryAfter: ipRetry,
          });
        }
        audit({ event: "auth.failure", ip: "redacted", surface: "api" });
        return null;
      }
      const retry = limiter.check(
        `token:${principal.tokenId}`,
        config.rateLimits.perTokenPerMinute,
      );
      if (retry !== null) {
        throw Object.assign(new Error("rate-limited"), { retryAfter: retry });
      }
      return principal;
    }),
    requireScopes(...scopes),
  ];

  app.setErrorHandler((error, request, reply) => {
    const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
    if (typeof retryAfter === "number") {
      rateLimited(reply, retryAfter);
      return;
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;
    if (statusCode === 413) {
      sendProblem(
        reply,
        413,
        "validation_failed",
        "Payload Too Large",
        "Request body exceeds the size limit.",
      );
      return;
    }
    if (statusCode === 400) {
      validationFailed(reply, "Request could not be parsed.");
      return;
    }
    if (statusCode === 415) {
      sendProblem(
        reply,
        415,
        "validation_failed",
        "Unsupported Media Type",
        "Request content type is not supported.",
      );
      return;
    }
    if (error instanceof ServerStoreError) {
      audit({ event: "store.error", code: error.code });
    }
    void request;
    sendProblem(
      reply,
      500,
      "internal",
      "Internal Server Error",
      "An internal error occurred.",
    );
  });

  app.setNotFoundHandler((request, reply) => {
    sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
    void request;
  });

  app.get("/metrics", async (request, reply) => {
    if (
      !metricsAuthorized(
        request.headers.authorization,
        config.metricsToken,
      )
    ) {
      return sendProblem(reply, 401, "unauthorized", "Unauthorized", "Metrics require a bearer token.");
    }
    return reply
      .header("content-type", metrics.contentType)
      .send(await metrics.render());
  });

  app.get("/health", async (_request, reply) => {
    return reply.send(HealthResponseSchema.parse({ status: "ok" }));
  });

  app.get("/ready", async (_request, reply) => {
    try {
      // Validate-only (MEDIUM-4): readiness never recreates deleted files.
      await store.validateReady();
    } catch {
      return sendProblem(
        reply,
        503,
        "internal",
        "Service Unavailable",
        "Server store is not ready.",
      );
    }
    return reply.send(ReadyResponseSchema.parse({ status: "ready" }));
  });

  app.get(
    "/v1/auth/me",
    { preHandler: authGuard() },
    async (request, reply) => {
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      return reply.send(
        AuthMeResponseSchema.parse({
          tokenId: principal.tokenId,
          workspaceId: principal.workspaceId,
          scopes: principal.scopes,
          expiresAt: principal.expiresAt,
        }),
      );
    },
  );

  app.post(
    "/v1/repositories",
    { preHandler: authGuard("admin") },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = RepositoryRegisterRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        validationFailed(
          reply,
          "Repository registration request is invalid.",
          parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
        return;
      }
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      const inputPath = parsed.data.path;
      if (/:\/\//u.test(inputPath)) {
        validationFailed(
          reply,
          "Only local repository paths are supported.",
        );
        return;
      }
      let layout;
      try {
        layout = await discoverRepositoryLayout(path.resolve(inputPath));
      } catch {
        sendProblem(
          reply,
          400,
          "repository_invalid",
          "Repository Invalid",
          "Repository path is not a supported local Git repository.",
        );
        return;
      }
      if (await isInsideDir(config.dataDir, layout.root)) {
        validationFailed(
          reply,
          "Server data directory must not be inside a repository.",
        );
        return;
      }
      // Canonical path is realpathed for dedupe (MEDIUM-6): junction/
      // symlink aliases of one checkout register once, whichever spelling
      // comes first. Identity derives from the canonical path so the
      // record, later runs (which root at canonicalPath), and reports
      // always agree (D3; location identity is spelling-sensitive, R-A).
      const canonicalPath = await canonicalizePath(layout.root);
      const gitRepositoryId = resolveRepositoryIdentity(canonicalPath).id;
      const { record, created } = await store.registerRepository({
        workspaceId: principal.workspaceId,
        canonicalPath,
        canonicalKey: canonicalKeyFor(canonicalPath),
        gitRepositoryId,
        displayName: displayNameForPath(canonicalPath),
      });
      audit({
        event: "repository.registered",
        tokenId: principal.tokenId,
        repositoryId: record.id,
        created,
      });
      return reply
        .status(created ? 201 : 200)
        .send(toRepositoryResponse(record));
    },
  );

  app.get(
    "/v1/repositories",
    { preHandler: authGuard("repo:read") },
    async (request, reply) => {
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      const records = await store.listRepositories(principal.workspaceId);
      return reply.send(
        RepositoryListResponseSchema.parse({
          repositories: records.map(toRepositoryResponse),
        }),
      );
    },
  );

  app.post(
    "/v1/analyses",
    { preHandler: authGuard("analysis:run") },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      const retry = limiter.check(
        `analyses:${principal.tokenId}`,
        config.rateLimits.analysesPerMinute,
      );
      if (retry !== null) {
        rateLimited(reply, retry);
        return;
      }
      const idempotencyKey = request.headers["idempotency-key"];
      if (
        typeof idempotencyKey !== "string" ||
        idempotencyKey.length === 0 ||
        idempotencyKey.length > 256
      ) {
        validationFailed(
          reply,
          "Idempotency-Key header is required.",
        );
        return;
      }
      const parsed = AnalysisCreateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        validationFailed(
          reply,
          "Analysis request is invalid.",
          parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
        return;
      }
      const repository = await store.getRepository(
        principal.workspaceId,
        parsed.data.repositoryId,
      );
      if (repository === null) {
        sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
        return;
      }
      const canonical = {
        repositoryId: parsed.data.repositoryId,
        base: parsed.data.base,
        head: parsed.data.head ?? null,
        worktree: parsed.data.worktree ?? false,
        comparison: parsed.data.comparison ?? "merge-base",
        includeUntracked: parsed.data.includeUntracked ?? false,
      };
      let outcome;
      try {
        outcome = await store.createRunIdempotent({
          workspaceId: principal.workspaceId,
          apiRepositoryId: repository.id,
          gitRepositoryId: repository.gitRepositoryId,
          base: canonical.base,
          head: canonical.head,
          worktree: canonical.worktree,
          comparison: canonical.comparison,
          includeUntracked: canonical.includeUntracked,
          requestHash: sha256Hex(stableStringify(canonical)),
          idempotencyKeyHash: sha256Hex(idempotencyKey),
          effectiveScanConfig: resolveScanConfig({}),
        });
      } catch (error) {
        if (error instanceof ServerStoreError && error.code === "STORE_CONFLICT") {
          sendProblem(
            reply,
            409,
            "conflict",
            "Conflict",
            "Idempotency key was already used with a different request.",
          );
          return;
        }
        throw error;
      }
      if (outcome.created) {
        audit({
          event: "analysis.created",
          tokenId: principal.tokenId,
          runId: outcome.record.id,
          repositoryId: repository.id,
        });
        analysisService.enqueue(outcome.record, repository.canonicalPath);
        return reply.status(202).send(toRunSummary(outcome.record));
      }
      reply.header("idempotent-replayed", "true");
      return reply.status(200).send(toRunSummary(outcome.record));
    },
  );

  const loadRunOr404 = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<RunRecord | null> => {
    const principal = request.principal;
    const runId = (request.params as { runId?: string }).runId ?? "";
    if (principal === undefined) {
      unauthorized(reply);
      return null;
    }
    if (!UUID_RE.test(runId)) {
      sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
      return null;
    }
    const record = await store.getRun(principal.workspaceId, runId);
    if (record === null) {
      sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
      return null;
    }
    return record;
  };

  app.get(
    "/v1/analyses/:runId",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      return reply.send(toRunSummary(record));
    },
  );

  app.post(
    "/v1/analyses/:runId/cancel",
    { preHandler: authGuard("analysis:run") },
    async (request, reply) => {
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      try {
        if (record.status === "running") {
          // Running cancellation (ADR-035 A6): PostgreSQL mode
          // flags the run and the worker observes it at the next
          // stage boundary; file mode cannot observe mid-flight.
          if (config.storage !== "postgres") {
            sendProblem(
              reply,
              409,
              "conflict",
              "Conflict",
              "Running analyses cannot be cancelled.",
            );
            return;
          }
          const flagged = await store.requestCancellation(
            principal.workspaceId,
            record.id,
          );
          // M5 review: re-read after flagging so a concurrent second
          // request (flagged=false because already flagged) returns
          // 200 idempotently while running, and a concurrent
          // completion returns 409 with a fresh terminal snapshot.
          const fresh = await store
            .getRun(principal.workspaceId, record.id)
            .catch(() => null);
          if (
            fresh !== null &&
            fresh.status === "running" &&
            fresh.cancelRequestedAt !== undefined &&
            fresh.cancelRequestedAt !== null
          ) {
            if (flagged) {
              audit({
                event: "analysis.cancel_requested",
                tokenId: principal.tokenId,
                runId: record.id,
              });
            }
            return reply.send(toRunSummary(fresh));
          }
          if (fresh !== null && fresh.status === "running") {
            sendProblem(
              reply,
              409,
              "conflict",
              "Conflict",
              "Cancellation could not be recorded.",
            );
            return;
          }
          sendProblem(
            reply,
            409,
            "conflict",
            "Conflict",
            "Run is already in a terminal state.",
          );
          return;
        }
        const cancelled = await store.transitionRun(
          principal.workspaceId,
          record.id,
          "cancelled",
          {
            completedAt: new Date().toISOString(),
            cancelRequestedAt: new Date().toISOString(),
          },
        );
        audit({
          event: "analysis.cancelled",
          tokenId: principal.tokenId,
          runId: record.id,
        });
        return reply.send(toRunSummary(cancelled));
      } catch (error) {
        if (error instanceof ServerStoreError && error.code === "STORE_CONFLICT") {
          const fresh = await store
            .getRun(principal.workspaceId, record.id)
            .catch(() => null);
          sendProblem(
            reply,
            409,
            "conflict",
            "Conflict",
            fresh?.status === "running"
              ? "Running analyses cannot be cancelled."
              : "Run is already in a terminal state.",
          );
          return;
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/analyses/:runId/retry",
    { preHandler: authGuard("analysis:run") },
    async (request, reply) => {
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      if (record.status !== "failed" || record.errorCode !== "dead-letter") {
        sendProblem(
          reply,
          409,
          "conflict",
          "Conflict",
          "Only dead-lettered runs can be retried.",
        );
        return;
      }
      if (record.worktree) {
        // M3 review: a working-tree retry would analyze whatever the
        // tree contains at retry time, not the original inputs.
        sendProblem(
          reply,
          409,
          "conflict",
          "Conflict",
          "Working-tree analyses cannot be retried.",
        );
        return;
      }
      let retry;
      try {
        retry = await analysisService.retryDeadLetter(record);
      } catch (error) {
        if (
          isChangeImpactError(error) &&
          error.code === "E_REPO_NOT_FOUND"
        ) {
          sendProblem(
            reply,
            409,
            "conflict",
            "Conflict",
            "The repository is no longer registered.",
          );
          return;
        }
        throw error;
      }
      audit({
        event: "analysis.retry_manual",
        tokenId: principal.tokenId,
        workspaceId: principal.workspaceId,
        fromRunId: record.id,
        toRunId: retry.record.id,
      });
      return reply.status(201).send(toRunSummary(retry.record));
    },
  );

  app.get(
    "/v1/analyses/:runId/events",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      const lastEventIdHeader = request.headers["last-event-id"];
      let lastId: number | undefined;
      if (lastEventIdHeader !== undefined) {
        if (
          typeof lastEventIdHeader !== "string" ||
          !/^\d+$/u.test(lastEventIdHeader)
        ) {
          validationFailed(reply, "Last-Event-ID must be a non-negative integer.");
          return;
        }
        lastId = Number(lastEventIdHeader);
        if (lastId > record.nextEventSeq - 1) {
          validationFailed(
            reply,
            "Last-Event-ID is ahead of the run event stream.",
          );
          return;
        }
      }
      const subscriberCountNow =
        config.storage === "postgres"
          ? pollSubscribers.get(record.id) ?? 0
          : analysisService.subscriberCount(record.id);
      if (subscriberCountNow >= 8) {
        sendProblem(
          reply,
          429,
          "rate_limited",
          "Too Many Requests",
          "Too many concurrent event streams for this run.",
        );
        return;
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      const frame = (event: SseEventRecord): string =>
        `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      let closed = false;
      let lastSent = lastId ?? 0;
      const buffered: SseEventRecord[] = [];
      let live = false;
      let pendingWrites = 0;
      const write = (chunk: string): void => {
        if (closed) return;
        try {
          const drained = reply.raw.write(chunk);
          if (!drained) {
            pendingWrites += 1;
            // Slow-client cap (R-E): close the connection rather than
            // buffering without bound or silently dropping events.
            if (pendingWrites > 100) cleanup();
          }
        } catch {
          cleanup();
        }
      };
      reply.raw.on("drain", () => {
        pendingWrites = 0;
      });
      const writeEvent = (event: SseEventRecord): void => {
        if (closed || event.seq <= lastSent) return;
        lastSent = event.seq;
        write(frame(event));
        // Terminal events close the stream (R-E).
        if (event.type === "done" || event.type === "error") cleanup();
      };
      // PostgreSQL mode: events arrive cross-process from the worker,
      // so the stream polls listRunEvents instead of subscribing to
      // in-process pub/sub (ADR-035 A1).
      const unsubscribe =
        config.storage === "postgres"
          ? (): void => undefined
          : analysisService.subscribe(record.id, (event) => {
              if (!live) {
                buffered.push(event);
                return;
              }
              writeEvent(event);
            });
      let pollTimer: NodeJS.Timeout | undefined;
      let pollCounted = false;
      // Count the stream immediately after hijack (still synchronous
      // here) so concurrent connects cannot overshoot the cap.
      if (config.storage === "postgres") {
        pollSubscribers.set(
          record.id,
          (pollSubscribers.get(record.id) ?? 0) + 1,
        );
        pollCounted = true;
      }
      const heartbeat = setInterval(() => write(": hb\n\n"), 15_000);
      heartbeat.unref();
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (pollCounted) {
          pollCounted = false;
          const remaining = (pollSubscribers.get(record.id) ?? 1) - 1;
          if (remaining <= 0) pollSubscribers.delete(record.id);
          else pollSubscribers.set(record.id, remaining);
        }
        unsubscribe();
        try {
          reply.raw.end();
        } catch {
          // Already closed by the peer.
        }
      };
      request.raw.on("close", cleanup);

      // Refresh after subscribing (replay-gap fix): events appended
      // between the snapshot load and subscribe are picked up here,
      // deduped against the live buffer by seq.
      const refreshed = await store
        .getRun(principal.workspaceId, record.id)
        .catch(() => null);
      const replayRecord = refreshed ?? record;
      const firstRetainedSeq =
        replayRecord.events[0]?.seq ?? replayRecord.nextEventSeq;
      if (lastId !== undefined && lastId < firstRetainedSeq - 1) {
        // Persisted (consumes a seq) so reconnects dedupe correctly.
        const expired = await store.appendEvent(
          principal.workspaceId,
          record.id,
          { type: "error", code: "events-expired" },
          "system",
        );
        write(frame(expired));
        cleanup();
        return;
      }
      for (const event of replayRecord.events) {
        writeEvent(event);
        if (closed) return;
      }
      const terminal = ["completed", "failed", "cancelled"].includes(
        replayRecord.status,
      );
      if (terminal) {
        cleanup();
        return;
      }
      live = true;
      buffered.sort((a, b) => a.seq - b.seq);
      for (const event of buffered) {
        writeEvent(event);
        if (closed) return;
      }
      if (config.storage === "postgres") {
        const poll = async (): Promise<void> => {
          if (closed) return;
          try {
            const events = await store.listRunEvents(
              principal.workspaceId,
              record.id,
              lastSent,
            );
            for (const event of events) {
              writeEvent(event);
              if (closed) return;
            }
            const fresh = await store
              .getRun(principal.workspaceId, record.id)
              .catch(() => null);
            if (
              fresh !== null &&
              ["completed", "failed", "cancelled"].includes(fresh.status)
            ) {
              const rest = await store
                .listRunEvents(principal.workspaceId, record.id, lastSent)
                .catch(() => []);
              for (const event of rest) {
                writeEvent(event);
                if (closed) return;
              }
              cleanup();
            }
          } catch {
            // Transient store errors retry on the next tick.
          }
        };
        pollTimer = setInterval(() => {
          void poll();
        }, 250);
        pollTimer.unref?.();
      }
    },
  );

  // --- P6-3 query API (runs, findings, evidence, reports, graph) ---

  const loadImpactForRecord = async (
    record: RunRecord,
    reply: FastifyReply,
  ): Promise<{ record: RunRecord; impact: ImpactReport } | null> => {
    if (record.status !== "completed") {
      sendProblem(
        reply,
        409,
        "conflict",
        "Conflict",
        "Run has not completed.",
      );
      return null;
    }
    const text = await store.loadReportText(record.id, "impact");
    if (text === null) {
      sendProblem(
        reply,
        409,
        "conflict",
        "Conflict",
        "Run report is unavailable.",
      );
      return null;
    }
    try {
      return {
        record,
        impact: parseImpactReport(JSON.parse(text) as unknown),
      };
    } catch {
      audit({ event: "store.error", code: "corrupt-report", runId: record.id });
      sendProblem(
        reply,
        500,
        "internal",
        "Internal Server Error",
        "Stored report is invalid.",
      );
      return null;
    }
  };

  const loadCompletedImpact = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ record: RunRecord; impact: ImpactReport } | null> => {
    const record = await loadRunOr404(request, reply);
    if (record === null) return null;
    return loadImpactForRecord(record, reply);
  };

  const RunsCursorSchema = z.strictObject({
    v: z.literal(1),
    filtersHash: z.string().regex(/^[a-f0-9]{64}$/u),
    lastCreatedAt: z.string().min(1),
    lastRunId: z.string().min(1),
  });
  const FindingsCursorSchema = z.strictObject({
    v: z.literal(1),
    runId: z.string().min(1),
    filtersHash: z.string().regex(/^[a-f0-9]{64}$/u),
    lastScore: z.number().nullable(),
    lastFindingId: z.string().min(1),
  });

  app.get(
    "/v1/analyses",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const principal = request.principal;
      if (principal === undefined) {
        unauthorized(reply);
        return;
      }
      const parsed = AnalysisListQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        validationFailed(
          reply,
          "Analysis list query is invalid.",
          parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
        return;
      }
      const query = parsed.data;
      const filtersHash = sha256Hex(
        stableStringify({
          repositoryId: query.repositoryId ?? null,
          status: query.status ?? null,
        }),
      );
      const key = await store.cursorKey();
      let cursor: z.infer<typeof RunsCursorSchema> | null = null;
      if (query.cursor !== undefined) {
        cursor = decodeCursor(query.cursor, key, RunsCursorSchema);
        if (cursor === null || cursor.filtersHash !== filtersHash) {
          validationFailed(reply, "Cursor is invalid or does not match this query.");
          return;
        }
      }
      const limit = query.limit ?? 50;
      const page = await store.listRunsPage(principal.workspaceId, {
        limit,
        ...(cursor !== null
          ? {
              cursor: {
                createdAt: cursor.lastCreatedAt,
                runId: cursor.lastRunId,
              },
            }
          : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.repositoryId !== undefined
          ? { repositoryId: query.repositoryId }
          : {}),
      });
      const nextCursor =
        page.nextCursor !== null
          ? encodeCursor(
              {
                v: 1,
                filtersHash,
                lastCreatedAt: page.nextCursor.createdAt,
                lastRunId: page.nextCursor.runId,
              },
              key,
            )
          : null;
      return reply.send(
        AnalysisListResponseSchema.parse({
          runs: page.runs.map(toRunSummary),
          nextCursor,
          corruptRunCount: page.corruptRunCount,
        }),
      );
    },
  );

  app.get(
    "/v1/analyses/:runId/findings",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      // Precedence (L4): unknown run 404 → query validation 400 → not-completed 409.
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const parsed = FindingsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        validationFailed(
          reply,
          "Findings query is invalid.",
          parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
        return;
      }
      const query = parsed.data;
      const band = query.band ?? query.severity;
      if (
        query.band !== undefined &&
        query.severity !== undefined &&
        query.band !== query.severity
      ) {
        validationFailed(reply, "Conflicting band and severity filters.");
        return;
      }
      const classification = query.classification ?? query.kind;
      if (
        query.classification !== undefined &&
        query.kind !== undefined &&
        query.classification !== query.kind
      ) {
        validationFailed(
          reply,
          "Conflicting classification and kind filters.",
        );
        return;
      }
      const classifications = new Set([
        "direct",
        "transitive",
        "public-surface",
        "test-only",
        "unknown",
      ]);
      if (classification !== undefined && !classifications.has(classification)) {
        validationFailed(reply, "Unknown classification filter.");
        return;
      }
      const loaded = await loadImpactForRecord(record, reply);
      if (loaded === null) return;
      const { impact } = loaded;
      const assessments = new Map<string, { score: number; band: string }>();
      if (impact.schemaVersion === "1.1") {
        for (const assessment of impact.riskAssessments) {
          assessments.set(assessment.findingId, {
            score: assessment.score,
            band: assessment.band,
          });
        }
      }
      const minConfidence = query.minConfidence ?? 0;
      const items = impact.findings
        .map((finding) => {
          const risk = assessments.get(finding.id);
          return {
            id: finding.id,
            targetType: finding.targetType,
            targetId: finding.targetId,
            targetPath: finding.targetPath,
            classification: finding.classification,
            depth: finding.depth,
            certainty: finding.certainty,
            confidence: finding.confidence,
            seedId: finding.seedId,
            evidenceRefs: [...finding.evidenceRefs],
            riskScore: risk?.score ?? null,
            riskBand:
              (risk?.band as "low" | "medium" | "high" | "critical" | undefined) ??
              null,
          };
        })
        .filter(
          (item) =>
            (band === undefined || item.riskBand === band) &&
            (classification === undefined ||
              item.classification === classification) &&
            (query.certainty === undefined ||
              item.certainty === query.certainty) &&
            item.confidence >= minConfidence,
        )
        .sort((a, b) => {
          const scoreA = a.riskScore ?? -1;
          const scoreB = b.riskScore ?? -1;
          if (scoreB !== scoreA) return scoreB - scoreA;
          // Code-unit order (L1): identical comparator to cursor resume.
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      const filtersHash = sha256Hex(
        stableStringify({
          band: band ?? null,
          classification: classification ?? null,
          certainty: query.certainty ?? null,
          minConfidence,
        }),
      );
      const key = await store.cursorKey();
      let startIndex = 0;
      if (query.cursor !== undefined) {
        const cursor = decodeCursor(query.cursor, key, FindingsCursorSchema);
        if (
          cursor === null ||
          cursor.runId !== record.id ||
          cursor.filtersHash !== filtersHash
        ) {
          validationFailed(
            reply,
            "Cursor is invalid or does not match this query.",
          );
          return;
        }
        const lastScore = cursor.lastScore ?? -1;
        startIndex = items.findIndex((item) => {
          const score = item.riskScore ?? -1;
          return (
            score < lastScore ||
            (score === lastScore && item.id > cursor.lastFindingId)
          );
        });
        if (startIndex < 0) startIndex = items.length;
      }
      const limit = query.limit ?? 50;
      const page = items.slice(startIndex, startIndex + limit);
      const last = page[page.length - 1];
      const nextCursor =
        startIndex + page.length < items.length && last !== undefined
          ? encodeCursor(
              {
                v: 1,
                runId: record.id,
                filtersHash,
                lastScore: last.riskScore,
                lastFindingId: last.id,
              },
              key,
            )
          : null;
      return reply.send(
        FindingsPageSchema.parse({
          findings: page,
          nextCursor,
          total: items.length,
        }),
      );
    },
  );

  app.get(
    "/v1/analyses/:runId/findings/:findingId",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const loaded = await loadCompletedImpact(request, reply);
      if (loaded === null) return;
      const { impact } = loaded;
      const findingId = (request.params as { findingId: string }).findingId;
      const finding = impact.findings.find((entry) => entry.id === findingId);
      if (finding === undefined) {
        sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
        return;
      }
      const v11 = impact.schemaVersion === "1.1" ? impact : undefined;
      const assessment =
        v11?.riskAssessments.find((entry) => entry.findingId === finding.id) ??
        null;
      const risk = assessment === null ? null : assessmentsOf(assessment);
      let coverageObservation: FindingDetailCoverage | null = null;
      if (v11 !== undefined && v11.coverage.status !== "not-provided") {
        if (finding.targetType === "symbol") {
          const observation = v11.coverage.symbols.find(
            (entry) => entry.symbolId === finding.targetId,
          );
          if (observation !== undefined) {
            coverageObservation = {
              kind: "symbol",
              symbolId: observation.symbolId,
              path: observation.path,
              fraction: observation.fraction,
              state: observation.state,
              provenance: observation.provenance,
            };
          }
        } else {
          const observation = v11.coverage.files.find(
            (entry) => entry.path === finding.targetPath,
          );
          if (observation !== undefined) {
            coverageObservation = {
              kind: "file",
              path: observation.path,
              format: observation.format,
              stale: observation.stale,
              fraction: observation.fraction,
            };
          }
        }
      }
      const evidenceById = new Map(impact.evidence.map((row) => [row.id, row]));
      return reply.send(
        FindingDetailResponseSchema.parse({
          finding: {
            id: finding.id,
            targetType: finding.targetType,
            targetId: finding.targetId,
            targetPath: finding.targetPath,
            classification: finding.classification,
            depth: finding.depth,
            certainty: finding.certainty,
            confidence: finding.confidence,
            seedId: finding.seedId,
            evidenceRefs: [...finding.evidenceRefs],
            riskScore: assessment?.score ?? null,
            riskBand: assessment?.band ?? null,
          },
          riskAssessment: risk,
          recommendations: (v11?.recommendations ?? [])
            .filter((entry) => entry.findingId === finding.id)
            .map((entry) => ({
              id: entry.id,
              testPath: entry.testPath,
              tier: entry.tier,
              certainty: entry.certainty,
              confidence: entry.confidence,
              basis: entry.basis,
            })),
          testGaps: (v11?.testGaps ?? [])
            .filter((entry) => entry.findingId === finding.id)
            .map((entry) => ({
              id: entry.id,
              reason: entry.reason,
              coverageState: entry.coverageState,
            })),
          coverageObservation,
          evidencePath: finding.evidenceRefs.map((evidenceId, position) => ({
            position,
            evidenceId,
            evidence: evidenceById.get(evidenceId) ?? null,
          })),
          linkedGaps: impact.gaps
            .filter((gap) => gap.filePath === finding.targetPath)
            .map((gap) => ({
              code: gap.code,
              detail: gap.detail,
              count: gap.count,
              ...(gap.filePath !== undefined
                ? { filePath: gap.filePath }
                : {}),
            })),
        }),
      );
    },
  );

  app.get(
    "/v1/analyses/:runId/evidence/:evidenceId",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const loaded = await loadCompletedImpact(request, reply);
      if (loaded === null) return;
      const evidenceId = (request.params as { evidenceId: string }).evidenceId;
      const row = loaded.impact.evidence.find((entry) => entry.id === evidenceId);
      if (row === undefined) {
        sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
        return;
      }
      return reply.send(EvidenceDetailSchema.parse(row));
    },
  );

  app.get(
    "/v1/analyses/:runId/report",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      // Precedence (L4): unknown run 404 → format validation 406 → not-completed 409.
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const formatRaw = (request.query as { format?: unknown }).format;
      const format =
        formatRaw === undefined ? "json" : formatRaw;
      if (format !== "json" && format !== "md" && format !== "html") {
        sendProblem(
          reply,
          406,
          "validation_failed",
          "Not Acceptable",
          "Unsupported report format.",
        );
        return;
      }
      const loaded = await loadImpactForRecord(record, reply);
      if (loaded === null) return;
      const { impact } = loaded;
      if (format === "json") {
        reply.header("content-type", "application/json");
        reply.header(
          "content-disposition",
          `inline; filename="impact-${record.id}.json"`,
        );
        return reply.send(stringifyImpactReport(impact));
      }
      if (format === "html") {
        reply.header("content-type", "text/html; charset=utf-8");
        reply.header(
          "content-disposition",
          `inline; filename="impact-${record.id}.html"`,
        );
        return reply.send(renderImpactHtml(impact));
      }
      if (impact.schemaVersion !== "1.1") {
        sendProblem(
          reply,
          406,
          "validation_failed",
          "Not Acceptable",
          "Markdown reports require impact-report 1.1.",
        );
        return;
      }
      const changeText = await store.loadReportText(record.id, "change");
      if (changeText === null) {
        sendProblem(
          reply,
          409,
          "conflict",
          "Conflict",
          "Run report is unavailable.",
        );
        return;
      }
      try {
        const changeReport = parseChangeReport(
          JSON.parse(changeText) as unknown,
        );
        const rendered = renderMarkdownReport({
          changeReport,
          impactReport: impact,
        });
        reply.header("content-type", "text/markdown; charset=utf-8");
        reply.header(
          "content-disposition",
          `inline; filename="impact-${record.id}.md"`,
        );
        return reply.send(rendered);
      } catch {
        audit({ event: "store.error", code: "corrupt-report", runId: record.id });
        sendProblem(
          reply,
          500,
          "internal",
          "Internal Server Error",
          "Stored report is invalid.",
        );
        return;
      }
    },
  );

  app.get(
    "/v1/analyses/:runId/graph",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      // Precedence (L4): unknown run 404 → query validation 400 → not-completed 409.
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const parsedQuery = GraphQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        validationFailed(
          reply,
          "Graph query is invalid.",
          parsedQuery.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        );
        return;
      }
      const loaded = await loadImpactForRecord(record, reply);
      if (loaded === null) return;
      const { impact } = loaded;
      const query = parsedQuery.data;
      const depth = query.depth ?? 2;
      const nodeLimit = query.nodeLimit ?? 200;
      const edgeLimit = query.edgeLimit ?? 400;
      const projection = projectGraph(impact, query.rootId, depth, nodeLimit, edgeLimit);
      if (projection === null) {
        sendProblem(
          reply,
          404,
          "not_found",
          "Not Found",
          "Graph root not found in this run.",
        );
        return;
      }
      return reply.send(
        GraphProjectionResponseSchema.parse({
          kind: "finding-evidence-projection",
          runId: record.id,
          rootId: projection.rootId,
          requestedRootId: query.rootId,
          depth,
          truncated: projection.truncated,
          omittedNodes: projection.omittedNodes,
          omittedEdges: projection.omittedEdges,
          nodes: projection.nodes,
          edges: projection.edges,
        }),
      );
    },
  );

  // --- P6-6 server AI: consent status/grant/revoke + explanations ---
  // Consent lives in a dedicated server-dir store (config.ai.consentDir);
  // provider identity derives ONLY from server env at startup. Browser
  // input can never supply provider/key/model (ADR-033).

  // Per-request resolution (R-J): identity/budget derive from the
  // captured server env on every AI request, never from request input.
  const currentAi = (): ApiAiConfig =>
    resolveServerAi(config.ai.sourceEnv, config.ai.sourceDataDir);

  const consentExpectation = (
    repositoryId: string,
    ai: ApiAiConfig,
  ): ConsentExpectation | null => {
    if (ai.identity === null || ai.resolved === null) return null;
    return {
      repositoryId,
      providerKind: ai.identity.providerKind,
      providerId: ai.identity.providerId,
      endpointIdentity: ai.identity.endpointIdentity,
      modelId: ai.identity.modelId,
      promptVersion: EXPLAIN_PROMPT_VERSION,
      maxPayloadBytes: ai.resolved.maxPayloadBytes,
    };
  };

  // R-J shape: booleans + policyVersion ONLY (no identity/record leak).
  const consentStatusFor = async (
    repositoryId: string,
  ): Promise<AiConsentStatusResponse> => {
    const ai = currentAi();
    let present = false;
    let valid = false;
    let revoked = false;
    let policyVersion: string | null = null;
    try {
      const store = await loadConsentStore(ai.consentDir);
      const found = store.records.find(
        (entry) => entry.repositoryId === repositoryId,
      );
      if (found !== undefined) {
        present = true;
        revoked = found.revokedAt !== null;
        policyVersion = found.policyVersion;
      }
      const expected = consentExpectation(repositoryId, ai);
      if (expected !== null) {
        validateConsent(store, expected);
        valid = true;
      }
    } catch {
      valid = false;
    }
    return AiConsentStatusResponseSchema.parse({
      repositoryId,
      configured: ai.configured,
      present,
      valid,
      revoked,
      policyVersion,
    });
  };

  const sendAiError = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (isChangeImpactError(error)) {
      switch (error.code) {
        case "E_AI_DISABLED":
          return sendProblem(reply, 403, "ai_disabled", "AI Disabled", "Server AI features are disabled or not allowed for this workspace.");
        case "E_AI_CONSENT_REQUIRED":
        case "E_AI_POLICY_UNVERIFIED":
          return sendProblem(reply, 403, "ai_consent_required", "AI Consent Required", "Valid AI consent is required for this repository and provider.");
        case "E_AI_PROVIDER_CONFIG":
        case "E_AI_PROVIDER_UNSUPPORTED":
        case "E_AI_ENDPOINT_REJECTED":
          return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
        default:
          return sendProblem(reply, 502, "internal", "Bad Gateway", "AI provider request failed.");
      }
    }
    return sendProblem(reply, 500, "internal", "Internal Server Error", "AI request failed.");
  };

  /** Gate 1+2+config (ADR-032/R-J): 403 ai_disabled, 503 ai_not_configured. */
  const assertAiAvailable = (reply: FastifyReply, ai: ApiAiConfig): boolean => {
    if (!ai.featuresEnabled || !ai.workspaceAllowed) {
      sendProblem(reply, 403, "ai_disabled", "AI Disabled", "Server AI features are disabled or not allowed for this workspace.");
      return false;
    }
    if (!ai.configured || consentExpectation("0".repeat(64), ai) === null) {
      sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
      return false;
    }
    return true;
  };

  app.get(
    "/v1/ai/consent",
    { preHandler: authGuard("report:read") },
    async (request, reply) => {
      const parsed = AiConsentStatusQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return validationFailed(reply, "Consent query is invalid.");
      }
      const principal = request.principal;
      if (principal === undefined) return unauthorized(reply);
      // R-J parity with grant: no consent-state oracle for repositories
      // not registered in this workspace.
      const repositories = await store.listRepositories(
        principal.workspaceId,
      );
      if (
        !repositories.some(
          (entry) => entry.gitRepositoryId === parsed.data.repositoryId,
        )
      ) {
        return sendProblem(reply, 404, "not_found", "Not Found", "Repository not found.");
      }
      return reply.send(
        await consentStatusFor(parsed.data.repositoryId),
      );
    },
  );

  app.post(
    "/v1/ai/consent",
    { preHandler: authGuard("admin") },
    async (request, reply) => {
      const parsed = AiConsentGrantRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationFailed(reply, "Consent grant is invalid.");
      }
      const principal = request.principal;
      if (principal === undefined) return unauthorized(reply);
      const ai = currentAi();
      if (!assertAiAvailable(reply, ai)) return;
      const repositories = await store.listRepositories(
        principal.workspaceId,
      );
      if (
        !repositories.some(
          (entry) => entry.gitRepositoryId === parsed.data.repositoryId,
        )
      ) {
        return sendProblem(reply, 404, "not_found", "Not Found", "Repository not found.");
      }
      const expected = consentExpectation(parsed.data.repositoryId, ai);
      if (expected === null) {
        return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
      }
      try {
        await grantConsent(ai.consentDir, {
          repositoryId: parsed.data.repositoryId,
          providerKind: expected.providerKind,
          providerId: expected.providerId,
          endpointIdentity: expected.endpointIdentity,
          modelId: expected.modelId,
          promptVersion: expected.promptVersion,
          maxPayloadBytes: expected.maxPayloadBytes,
          retentionAcknowledged: true,
        });
      } catch (error) {
        return sendAiError(reply, error);
      }
      audit({
        event: "ai.consent.granted",
        tokenId: principal.tokenId,
        workspaceId: principal.workspaceId,
        repositoryId: parsed.data.repositoryId,
      });
      return reply.send(
        await consentStatusFor(parsed.data.repositoryId),
      );
    },
  );

  app.delete(
    "/v1/ai/consent",
    { preHandler: authGuard("admin") },
    async (request, reply) => {
      const parsed = AiConsentRevokeQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return validationFailed(reply, "Consent revoke query is invalid.");
      }
      const principal = request.principal;
      if (principal === undefined) return unauthorized(reply);
      try {
        await revokeConsent(
          config.ai.consentDir,
          parsed.data.repositoryId,
        );
      } catch (error) {
        return sendAiError(reply, error);
      }
      audit({
        event: "ai.consent.revoked",
        tokenId: principal.tokenId,
        workspaceId: principal.workspaceId,
        repositoryId: parsed.data.repositoryId,
      });
      return reply.send(
        await consentStatusFor(parsed.data.repositoryId),
      );
    },
  );

  app.post(
    "/v1/analyses/:runId/explanations",
    { preHandler: authGuard("ai:invoke") },
    async (request, reply) => {
      // Precedence: unknown run 404 → body 400 → not-completed 409 →
      // AI gates (403/503) → consent 403 → unknown finding 404 → provider 502.
      const record = await loadRunOr404(request, reply);
      if (record === null) return;
      const parsed = AiExplanationRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationFailed(reply, "Explanation request is invalid.");
      }
      const loaded = await loadImpactForRecord(record, reply);
      if (loaded === null) return;
      const ai = currentAi();
      if (!assertAiAvailable(reply, ai)) return;
      const { impact } = loaded;
      const expected = consentExpectation(impact.scan.repositoryId, ai);
      if (expected === null) {
        return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
      }
      try {
        await checkConsent(ai.consentDir, expected);
      } catch (error) {
        return sendAiError(reply, error);
      }
      if (!impact.findings.some((entry) => entry.id === parsed.data.findingId)) {
        return sendProblem(reply, 404, "not_found", "Not Found", "Finding not found.");
      }
      const resolved = ai.resolved;
      const envSettings = ai.envSettings;
      if (resolved === null || envSettings === null) {
        return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
      }
      let provider: ExplanationProvider;
      try {
        if (options.aiProviderOverride !== undefined) {
          const override = options.aiProviderOverride;
          const identity = ai.identity;
          if (
            identity === null ||
            override.id !== identity.providerId ||
            override.kind !== identity.providerKind ||
            override.endpointIdentity !== identity.endpointIdentity ||
            override.model !== identity.modelId
          ) {
            return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
          }
          const configCheck = ProviderConfigSchema.safeParse({
            kind: identity.providerKind,
            baseUrl: resolved.baseUrl ?? "",
            model: identity.modelId,
            timeoutMs: resolved.timeoutMs,
            maxResponseBytes: resolved.maxResponseBytes,
          });
          if (
            !configCheck.success ||
            (identity.providerKind === "remote" &&
              envSettings.apiKey === undefined)
          ) {
            return sendProblem(reply, 503, "ai_not_configured", "AI Not Configured", "The server AI provider is not configured correctly.");
          }
          provider = override;
        } else {
          provider = createOpenAiCompatibleProvider(
            {
              kind: expected.providerKind,
              baseUrl: resolved.baseUrl ?? "",
              model: expected.modelId,
              timeoutMs: resolved.timeoutMs,
              maxResponseBytes: resolved.maxResponseBytes,
            },
            {
              ...(envSettings.apiKey !== undefined
                ? { apiKey: envSettings.apiKey }
                : {}),
            },
          );
        }
      } catch (error) {
        return sendAiError(reply, error);
      }
      try {
        const artifact = await explainFindingWithProvider(
          impact,
          parsed.data.findingId,
          provider,
          {
            maxPayloadBytes: expected.maxPayloadBytes,
            signal: AbortSignal.timeout(resolved.timeoutMs + 5000),
          },
        );
        const validated = AiExplanationArtifactSchema.parse(artifact);
        const principal = request.principal;
        audit({
          event: "ai.explanation.requested",
          tokenId: principal?.tokenId ?? null,
          runId: record.id,
          findingId: parsed.data.findingId,
          status: validated.status,
        });
        return reply.send(validated);
      } catch (error) {
        return sendAiError(reply, error);
      }
    },
  );

  // --- P7-2 GitHub webhook inbox + bindings (ADR-034 R-H/R-I/R-J) ---
  // The webhook route exists ONLY in explicit webhook deployment mode
  // (secret configured at boot); binding management is admin-only.

  const GitHubBindingRequestSchema = z.strictObject({
    githubRepositoryId: z.number().int().positive(),
    apiRepositoryId: z.string().uuid(),
  });

  if (config.github !== undefined) {
    const webhookSecret = config.github.app.webhookSecret;

    app.register(async (instance) => {
      // Route-scoped raw parser: exact bytes for HMAC, verified before
      // any JSON parsing (ADR-034 A4). Other routes keep the JSON parser.
      instance.addContentTypeParser(
        "application/json",
        { parseAs: "buffer" },
        (_request, body, done) => {
          done(null, body);
        },
      );

      instance.post("/v1/github/webhook", async (request, reply) => {
        // Rate bucket already charged in onRequest (before parsing).
        const mediaType = (request.headers["content-type"] ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        if (mediaType !== "application/json" || !Buffer.isBuffer(request.body)) {
          return sendProblem(
            reply,
            415,
            "validation_failed",
            "Unsupported Media Type",
            "Webhook content type must be application/json.",
          );
        }
        const rawBody = request.body as Buffer;
        const signature = request.headers["x-hub-signature-256"];
        if (
          !verifyWebhookSignature(
            rawBody,
            typeof signature === "string" ? signature : null,
            webhookSecret,
          )
        ) {
          // F11: HMAC failures are auth failures and must be audited.
          audit({
            event: "auth.webhook_failure",
            surface: "webhook",
          });
          return sendProblem(
            reply,
            401,
            "unauthorized",
            "Unauthorized",
            "Webhook signature verification failed.",
          );
        }
        const deliveryId = request.headers["x-github-delivery"];
        if (typeof deliveryId !== "string" || !isValidDeliveryId(deliveryId)) {
          return validationFailed(reply, "GitHub delivery header is invalid.");
        }
        const eventHeader = request.headers["x-github-event"];
        if (typeof eventHeader !== "string" || eventHeader.length === 0) {
          return validationFailed(reply, "GitHub event header is invalid.");
        }
        if (eventHeader !== "pull_request") {
          return reply.status(202).send({ ignored: true });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString("utf8")) as unknown;
        } catch {
          return validationFailed(reply, "Webhook payload is malformed.");
        }
        let classification;
        try {
          classification = classifyWebhookDelivery(eventHeader, payload);
        } catch (error) {
          if (error instanceof WebhookPayloadError) {
            return validationFailed(reply, "Webhook payload is malformed.");
          }
          throw error;
        }
        if (classification.kind === "ignored") {
          return reply.status(202).send({ ignored: true });
        }
        if (classification.kind === "closed") {
          const ws = await store.workspaceId();
          const superseded = await store.supersedeOpenDeliveriesForPull(
            ws,
            classification.repositoryId,
            classification.pullNumber,
            classification.headSha,
          );
          audit({
            event: "github.pull.closed",
            deliveryId,
            repositoryId: classification.repositoryId,
            pullNumber: classification.pullNumber,
            superseded,
          });
          return reply
            .status(202)
            .send({ ignored: true, closed: true, superseded });
        }
        const event = classification.event;
        const workspaceId = await store.workspaceId();
        try {
          const recorded = await store.recordGitHubDelivery({
            deliveryId,
            workspaceId,
            installationId: event.installationId,
            repositoryId: event.repositoryId,
            pullNumber: event.pullNumber,
            action: event.action,
            draft: event.draft,
            baseSha: event.baseSha,
            headSha: event.headSha,
            baseRepositoryId: event.baseRepositoryId,
            headRepositoryId: event.headRepositoryId,
            // Persisted at acceptance (ADR-034 A2): retries after a
            // restart/env change reuse this exact gate decision.
            effectiveConfig: buildEffectiveConfig(
              config.github as NonNullable<typeof config.github>,
            ),
          });
          audit({
            event: recorded.deduplicated
              ? "github.delivery.deduplicated"
              : "github.delivery.accepted",
            deliveryId,
            repositoryId: event.repositoryId,
            pullNumber: event.pullNumber,
          });
          return reply.status(202).send({
            accepted: true,
            deduplicated: recorded.deduplicated,
            ...(recorded.requeued ? { requeued: true } : {}),
          });
        } catch (error) {
          if (
            error instanceof ServerStoreError &&
            error.code === "STORE_TOO_LARGE"
          ) {
            return sendProblem(
              reply,
              503,
              "internal",
              "Service Unavailable",
              "GitHub delivery inbox is full.",
            );
          }
          throw error;
        }
      });
    });

    app.post(
      "/v1/github/bindings",
      { preHandler: authGuard("admin") },
      async (request, reply) => {
        const parsed = GitHubBindingRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return validationFailed(reply, "GitHub binding is invalid.");
        }
        const principal = request.principal;
        if (principal === undefined) return unauthorized(reply);
        const repositories = await store.listRepositories(
          principal.workspaceId,
        );
        if (
          !repositories.some((r) => r.id === parsed.data.apiRepositoryId)
        ) {
          return sendProblem(reply, 404, "not_found", "Not Found", "Repository not found.");
        }
        const binding = await store.putGitHubBinding({
          workspaceId: principal.workspaceId,
          githubRepositoryId: parsed.data.githubRepositoryId,
          apiRepositoryId: parsed.data.apiRepositoryId,
        });
        audit({
          event: "github.binding.created",
          tokenId: principal.tokenId,
          workspaceId: principal.workspaceId,
          githubRepositoryId: binding.githubRepositoryId,
        });
        return reply.status(201).send(GitHubBindingSchema.parse(binding));
      },
    );

    app.get(
      "/v1/github/bindings",
      { preHandler: authGuard("admin") },
      async (request, reply) => {
        const principal = request.principal;
        if (principal === undefined) return unauthorized(reply);
        const bindings = await store.listGitHubBindings(
          principal.workspaceId,
        );
        return reply.send({
          bindings: bindings.map((b) => GitHubBindingSchema.parse(b)),
        });
      },
    );

    app.delete(
      "/v1/github/bindings/:githubRepositoryId",
      { preHandler: authGuard("admin") },
      async (request, reply) => {
        const principal = request.principal;
        if (principal === undefined) return unauthorized(reply);
        const raw = (request.params as { githubRepositoryId?: string })
          .githubRepositoryId;
        if (raw === undefined || !/^\d+$/u.test(raw)) {
          return sendProblem(reply, 404, "not_found", "Not Found", "Binding not found.");
        }
        const deleted = await store.deleteGitHubBinding(
          principal.workspaceId,
          Number(raw),
        );
        if (!deleted) {
          return sendProblem(reply, 404, "not_found", "Not Found", "Binding not found.");
        }
        audit({
          event: "github.binding.deleted",
          tokenId: principal.tokenId,
          workspaceId: principal.workspaceId,
          githubRepositoryId: Number(raw),
        });
        return reply.status(204).send();
      },
    );
  }

  return app;
}

/** Boot-time containment: data dir must not live inside a registered repo. */
export async function assertDataDirOutsideRepositories(
  store: ServerStore,
  dataDir: string,
): Promise<void> {
  const workspaceId = await store.workspaceId();
  const repositories = await store.listRepositories(workspaceId);
  for (const record of repositories) {
    if (await isInsideDir(dataDir, record.canonicalPath)) {
      throw new Error(
        "Server data directory is inside a registered repository.",
      );
    }
  }
}
