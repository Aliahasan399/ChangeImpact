import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  AnalysisCreateRequestSchema,
  AuthMeResponseSchema,
  HealthResponseSchema,
  ReadyResponseSchema,
  RepositoryListResponseSchema,
  RepositoryRegisterRequestSchema,
  RepositoryResponseSchema,
  RunSummaryResponseSchema,
  type RunSummaryResponse,
  type TokenScope,
} from "@changeimpact/core/api";
import { stableStringify } from "@changeimpact/report";
import {
  discoverRepositoryLayout,
  resolveRepositoryIdentity,
} from "@changeimpact/git-intel";
import {
  ServerStoreError,
  canonicalKeyFor,
  displayNameForPath,
  type FileServerStore,
  type RepositoryRecord,
  type RunRecord,
  type SseEventRecord,
} from "@changeimpact/server-store";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { AnalysisService } from "./analysis-service.js";
import {
  FixedWindowRateLimiter,
  authenticate,
  bearerToken,
  rateLimited,
  requireScopes,
} from "./auth.js";
import type { ApiConfig } from "./config.js";
import {
  sendProblem,
  unauthorized,
  validationFailed,
} from "./problem.js";

export interface BuildAppOptions {
  store: FileServerStore;
  config: ApiConfig;
  /** Structured audit sink (token ids only — never secrets). */
  audit?: (event: Record<string, unknown>) => void;
  analysisService?: AnalysisService;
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
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function defaultAudit(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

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
  const audit = options.audit ?? defaultAudit;
  const analysisService =
    options.analysisService ??
    new AnalysisService(store, config.maxConcurrentAnalyses, audit);
  const limiter = new FixedWindowRateLimiter();
  const app = Fastify({ bodyLimit: 1024 * 1024, logger: false });

  // CORS allowlist + security headers (ADR-033 §3). Never wildcard.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "DENY");
    reply.header(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'",
    );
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
    // Unauthenticated flood guard per IP (health exempt).
    if (
      bearerToken(request) === null &&
      request.url.startsWith("/v1/")
    ) {
      const retry = limiter.check(
        `ip:${request.ip}`,
        config.rateLimits.unauthenticatedPerMinute,
      );
      if (retry !== null) rateLimited(reply, retry);
    }
  });

  app.addHook("preValidation", async (request, reply) => {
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
        audit({ event: "auth.failure", ip: "redacted" });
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
        const cancelled = await store.transitionRun(
          principal.workspaceId,
          record.id,
          "cancelled",
          { completedAt: new Date().toISOString() },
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
              ? "Running analyses cannot be cancelled in Phase 6."
              : "Run is already in a terminal state.",
          );
          return;
        }
        throw error;
      }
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
      if (analysisService.subscriberCount(record.id) >= 8) {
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
      const unsubscribe = analysisService.subscribe(record.id, (event) => {
        if (!live) {
          buffered.push(event);
          return;
        }
        writeEvent(event);
      });
      const heartbeat = setInterval(() => write(": hb\n\n"), 15_000);
      heartbeat.unref();
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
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
    },
  );

  return app;
}

/** Boot-time containment: data dir must not live inside a registered repo. */
export async function assertDataDirOutsideRepositories(
  store: FileServerStore,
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
