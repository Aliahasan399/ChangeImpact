/**
 * Loopback origin pinning (ADR-033 R-I): browser origins are trusted only
 * when their hostname is a loopback literal. A DNS-rebinding attack
 * presents the attacker's domain as Host, which fails this check even
 * though it resolves to loopback.
 */
export function originAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    const originUrl = new URL(origin);
    // Compare host (with port) to host — hostname alone drops the port
    // and would reject every legitimate :3000 browser origin.
    const host = new URL(request.url).host;
    const loopback = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
    return loopback.has(originUrl.hostname) && originUrl.host === host;
  } catch {
    return false;
  }
}
