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
    // and would reject every legitimate :3000 browser origin. Next.js
    // rewrites request.url's host to its bind hostname (localhost), so
    // also accept an exact match against the Host header. The loopback
    // hostname pin still blocks DNS-rebinding origins (evil.example
    // resolving to loopback is not a loopback literal).
    const urlHost = new URL(request.url).host;
    const headerHost = request.headers.get("host");
    const loopback = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
    return (
      loopback.has(originUrl.hostname) &&
      (originUrl.host === urlHost || originUrl.host === headerHost)
    );
  } catch {
    return false;
  }
}
