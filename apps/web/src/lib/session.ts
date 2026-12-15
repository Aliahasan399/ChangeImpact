import { randomBytes } from "node:crypto";

/**
 * Server-side browser sessions (ADR-033 R-I): the opaque sid lives in an
 * HttpOnly cookie; the bearer token exists only in this process memory
 * (never in browser-readable storage). Restart = re-login (documented).
 */
export const SESSION_COOKIE = "ci_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface WebSession {
  sid: string;
  token: string;
  workspaceId: string;
  scopes: string[];
  expiresAt: number;
}

// globalThis singleton: route handlers and RSC pages may load this module
// as separate instances in one process (Turbopack chunk graphs); a plain
// module-level Map would silently split the session store.
const globalStore = globalThis as unknown as Record<
  string,
  Map<string, WebSession> | undefined
>;
const sessions: Map<string, WebSession> =
  globalStore["__changeimpactWebSessions"] ??
  (globalStore["__changeimpactWebSessions"] = new Map());

export function apiBaseUrl(): string {
  const raw = process.env["CHANGEIMPACT_API_URL"];
  if (raw === undefined || raw.length === 0) return "http://127.0.0.1:3100";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "http://127.0.0.1:3100";
    }
    return url.origin;
  } catch {
    return "http://127.0.0.1:3100";
  }
}

export function createSession(
  token: string,
  identity: { workspaceId: string; scopes: string[] },
): string {
  const now = Date.now();
  for (const [sid, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(sid);
  }
  if (sessions.size > 1000) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  const sid = randomBytes(32).toString("base64url");
  sessions.set(sid, {
    sid,
    token,
    workspaceId: identity.workspaceId,
    scopes: identity.scopes,
    expiresAt: now + SESSION_TTL_MS,
  });
  return sid;
}

export function getSession(sid: string | undefined): WebSession | null {
  if (sid === undefined || sid.length === 0) return null;
  const session = sessions.get(sid);
  if (session === undefined) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(sid);
    return null;
  }
  return session;
}

export function destroySession(sid: string | undefined): void {
  if (sid !== undefined) sessions.delete(sid);
}
