import { promises as fs } from "node:fs";
import path from "node:path";
import {
  AuthMeResponseSchema,
  HealthResponseSchema,
  ReadyResponseSchema,
  RepositoryListResponseSchema,
  RepositoryRegisterRequestSchema,
  RepositoryResponseSchema,
  type TokenScope,
} from "@changeimpact/core/api";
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
} from "@changeimpact/server-store";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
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
