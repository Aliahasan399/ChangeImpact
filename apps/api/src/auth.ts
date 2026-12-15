import type { TokenScope } from "@changeimpact/core/api";
import type { TokenPrincipal } from "@changeimpact/server-store";
import type { FastifyReply, FastifyRequest } from "fastify";
import { forbidden, sendProblem, unauthorized } from "./problem.js";

declare module "fastify" {
  interface FastifyRequest {
    principal?: TokenPrincipal;
  }
}

/** In-memory fixed-window rate limiter (per principal / per IP). */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();

  constructor(private readonly windowMs: number = 60_000) {}

  /** Returns retry-after seconds when limited, else null (allowed). */
  check(key: string, limit: number, now: number = Date.now()): number | null {
    if (this.buckets.size > 10_000) {
      for (const [bucketKey, bucket] of this.buckets) {
        if (now - bucket.windowStart >= this.windowMs) {
          this.buckets.delete(bucketKey);
        }
      }
    }
    let bucket = this.buckets.get(key);
    if (bucket === undefined || now - bucket.windowStart >= this.windowMs) {
      bucket = { windowStart: now, count: 0 };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000));
    }
    return null;
  }
}

export function rateLimited(reply: FastifyReply, retryAfter: number): FastifyReply {
  reply.header("retry-after", String(retryAfter));
  return sendProblem(
    reply,
    429,
    "rate_limited",
    "Too Many Requests",
    "Rate limit exceeded; retry shortly.",
  );
}

export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
  return match?.[1] ?? null;
}

export type PrincipalVerifier = (
  rawToken: string,
  request: FastifyRequest,
) => Promise<TokenPrincipal | null>;

/** Authenticate (401) when no/invalid bearer token is presented. */
export function authenticate(verify: PrincipalVerifier) {
  return async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const raw = bearerToken(request);
    if (raw === null) {
      unauthorized(reply);
      return;
    }
    const principal = await verify(raw, request);
    if (principal === null) {
      unauthorized(reply);
      return;
    }
    request.principal = principal;
  };
}

/** Require every listed scope (403 when missing). Run after authenticate. */
export function requireScopes(...scopes: TokenScope[]) {
  return async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const principal = request.principal;
    if (principal === undefined) {
      unauthorized(reply);
      return;
    }
    if (scopes.some((scope) => !principal.scopes.includes(scope))) {
      forbidden(reply);
    }
  };
}
