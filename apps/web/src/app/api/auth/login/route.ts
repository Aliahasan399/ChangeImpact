import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { apiBaseUrl, createSession, SESSION_COOKIE } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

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
  let token: unknown;
  try {
    token = (await request.json())["token"];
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
    });
    if (res.ok) {
      const body = (await res.json()) as {
        workspaceId?: unknown;
        scopes?: unknown;
      };
      if (typeof body.workspaceId === "string" && Array.isArray(body.scopes)) {
        identity = {
          workspaceId: body.workspaceId,
          scopes: body.scopes.filter((s): s is string => typeof s === "string"),
        };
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
  const secure =
    new URL(request.url).protocol === "https:" ||
    request.headers.get("x-forwarded-proto") === "https";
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
