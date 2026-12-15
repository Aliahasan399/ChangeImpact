import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { readBodyCapped } from "@/lib/http-body";
import { originAllowed } from "@/lib/origin";
import {
  apiBaseUrl,
  destroySession,
  getSession,
  SESSION_COOKIE,
} from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_FORWARD_BYTES = 1024 * 1024;

function problem(status: number, code: string, detail: string): NextResponse {
  return NextResponse.json({ code, detail }, { status });
}

/** Reject dot/backslash traversal segments in raw and decoded forms (M1). */
function safeSegments(path: string[]): string[] | null {
  const decoded: string[] = [];
  for (const segment of path) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      value.length === 0 ||
      value === "." ||
      value === ".." ||
      value.includes("/") ||
      value.includes("\\") ||
      value.includes("\0")
    ) {
      return null;
    }
    decoded.push(value);
  }
  return decoded;
}

/**
 * Thin authenticated proxy to the Fastify API (ADR-033 R-I): forwards
 * method/path/query/body and streams SSE; no business logic lives here.
 * Mutations additionally require the custom CSRF header + same-origin.
 */
async function handle(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const { path } = await context.params;
  const cookieStore = await cookies();
  const sid = cookieStore.get(SESSION_COOKIE)?.value;
  const session = getSession(sid);
  if (session === null) {
    return problem(401, "unauthorized", "Not signed in.");
  }
  const method = request.method;
  if (method !== "GET") {
    if (
      request.headers.get("x-changeimpact-request") !== "1" ||
      !originAllowed(request)
    ) {
      return problem(403, "forbidden", "Cross-origin mutation rejected.");
    }
  }
  let body: string | undefined;
  if (method !== "GET" && method !== "DELETE") {
    body = (await readBodyCapped(request, MAX_FORWARD_BYTES)) ?? undefined;
    if (body === undefined) {
      return problem(413, "validation_failed", "Request body too large.");
    }
  }
  const segments = safeSegments(path);
  if (segments === null) {
    return problem(400, "validation_failed", "Invalid path.");
  }
  const incomingUrl = new URL(request.url);
  const upstreamPath = `/v1/${segments.map(encodeURIComponent).join("/")}`;
  // Confinement assert (M1): normalized pathname must stay under /v1/.
  if (!new URL(upstreamPath, "http://proxy.invalid").pathname.startsWith("/v1/")) {
    return problem(400, "validation_failed", "Invalid path.");
  }
  const upstreamUrl = `${apiBaseUrl()}${upstreamPath}${incomingUrl.search}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.token}`,
  };
  const contentType = request.headers.get("content-type");
  if (contentType !== null) headers["content-type"] = contentType;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey !== null) headers["idempotency-key"] = idempotencyKey;
  const lastEventId = request.headers.get("last-event-id");
  if (lastEventId !== null) headers["last-event-id"] = lastEventId;

  const isEventStream = segments[segments.length - 1] === "events";
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      cache: "no-store",
      signal: isEventStream
        ? request.signal
        : AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
    });
  } catch {
    return problem(502, "internal", "API unreachable.");
  }

  const responseHeaders = new Headers();
  for (const name of [
    "content-type",
    "content-disposition",
    "retry-after",
    "idempotent-replayed",
    "x-accel-buffering",
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  const response = new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
  if (upstream.status === 401) {
    // Mid-session revocation: destroy the session and clear the cookie.
    destroySession(sid);
    response.headers.set(
      "set-cookie",
      `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    );
  }
  return response;
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
