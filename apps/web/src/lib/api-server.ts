import { cookies } from "next/headers";
import { apiBaseUrl, destroySession, getSession, SESSION_COOKIE, type WebSession } from "./session";

/** Server-only API access: bearer token never leaves the Next process. */

export async function requireSession(): Promise<WebSession | null> {
  const store = await cookies();
  return getSession(store.get(SESSION_COOKIE)?.value);
}

export async function destroyCurrentSession(): Promise<void> {
  const store = await cookies();
  destroySession(store.get(SESSION_COOKIE)?.value);
}

export type ApiFetchResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; unauthorized: true }
  | { ok: false; unauthorized?: false; status: number; detail: string };

export async function apiFetch<T>(
  session: WebSession,
  path: string,
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } },
  init?: RequestInit,
): Promise<ApiFetchResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, {
      ...init,
      cache: "no-store",
      headers: {
        authorization: `Bearer ${session.token}`,
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    return { ok: false, status: 0, detail: "API unreachable" };
  }
  if (response.status === 401) {
    return { ok: false, unauthorized: true };
  }
  if (!response.ok) {
    return { ok: false, status: response.status, detail: "API request failed" };
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return { ok: false, status: 500, detail: "API response failed validation" };
  }
  return { ok: true, status: response.status, data: parsed.data };
}
