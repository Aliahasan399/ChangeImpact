import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { readBodyCapped } from "@/lib/http-body";
import { originAllowed } from "@/lib/origin";
import { apiBaseUrl, createSession, SESSION_COOKIE } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Exchange a pasted bearer token for an opaque HttpOnly session cookie
 * (ADR-033 R-I). The token is validated server-to-server against
 * /v1/auth/me and then held only in Next-process memory.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (!originAllowed(request)) {
    return NextResponse.json(
      { code: "forbidden", detail: "Origin not allowed." },
      { status: 403 },
    );
  }
  if (request.headers.get("x-changeimpact-request") !== "1") {
    return NextResponse.json(
      { code: "forbidden", detail: "Missing required request header." },
      { status: 403 },
    );
  }
  let token: unknown;
  const bodyText = await readBodyCapped(request, 8192);
  if (bodyText === null) {
    return NextResponse.json(
      { code: "validation_failed", detail: "Request body too large." },
      { status: 413 },
    );
  }
  try {
    token = (JSON.parse(bodyText) as { token?: unknown }).token;
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || token.length === 0 || token.length > 512) {
    return NextResponse.json(
      { code: "validation_failed", detail: "Token is required." },
      { status: 400 },
    );
  }
  let identity: { workspaceId: string; scopes: string[] } | null = null;
  try {
    const res = await fetch(`${apiBaseUrl()}/v1/auth/me`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const body = (await res.json()) as {
        workspaceId?: unknown;
        scopes?: unknown;
      };
      const scopes = Array.isArray(body.scopes)
        ? body.scopes.filter((s): s is string => typeof s === "string")
        : [];
      if (typeof body.workspaceId === "string" && scopes.length > 0) {
        identity = { workspaceId: body.workspaceId, scopes };
      }
    }
  } catch {
    identity = null;
  }
  if (identity === null) {
    return NextResponse.json(
      { code: "unauthorized", detail: "Token was rejected by the API." },
      { status: 401 },
    );
  }
  const sid = createSession(token, identity);
  const store = await cookies();
  // Secure only on real https (or behind an explicitly trusted proxy).
  const secure =
    new URL(request.url).protocol === "https:" ||
    (process.env["CHANGEIMPACT_TRUST_PROXY"] === "1" &&
      request.headers.get("x-forwarded-proto") === "https");
  store.set(SESSION_COOKIE, sid, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: 12 * 60 * 60,
    secure,
  });
  return NextResponse.json({
    workspaceId: identity.workspaceId,
    scopes: identity.scopes,
  });
}
