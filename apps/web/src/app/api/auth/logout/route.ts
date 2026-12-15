import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { originAllowed } from "@/lib/origin";
import { destroySession, SESSION_COOKIE } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<NextResponse> {
  if (
    !originAllowed(request) ||
    request.headers.get("x-changeimpact-request") !== "1"
  ) {
    return NextResponse.json(
      { code: "forbidden", detail: "Cross-origin mutation rejected." },
      { status: 403 },
    );
  }
  const store = await cookies();
  destroySession(store.get(SESSION_COOKIE)?.value);
  store.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
  return NextResponse.json({ ok: true });
}
