import { describe, expect, it } from "vitest";
import { originAllowed } from "../src/lib/origin.js";

function requestWith(origin: string | null, url = "http://127.0.0.1:3000/api/auth/login"): Request {
  const headers = new Headers();
  if (origin !== null) headers.set("origin", origin);
  return new Request(url, { headers });
}

describe("originAllowed (loopback pinning)", () => {
  it("accepts same-host loopback origins including the dev port", () => {
    expect(originAllowed(requestWith("http://127.0.0.1:3000"))).toBe(true);
    expect(originAllowed(requestWith("http://localhost:3000"))).toBe(false);
    expect(
      originAllowed(
        requestWith("http://localhost:3000", "http://localhost:3000/api/auth/login"),
      ),
    ).toBe(true);
    expect(
      originAllowed(
        requestWith("http://[::1]:3000", "http://[::1]:3000/api/auth/login"),
      ),
    ).toBe(true);
  });

  it("accepts Host-header match when Next rewrites request.url host to localhost", () => {
    // next start rewrites request.url to http://localhost:3000/... even
    // when the browser used http://127.0.0.1:3000 (Host header preserved).
    const headers = new Headers({
      origin: "http://127.0.0.1:3000",
      host: "127.0.0.1:3000",
    });
    const request = new Request("http://localhost:3000/api/auth/login", {
      headers,
    });
    expect(originAllowed(request)).toBe(true);
  });

  it("pins loopback alias acceptance and rejects host/port mismatches", () => {
    const withHeaders = (
      origin: string,
      host: string,
      url = "http://localhost:3000/api/auth/login",
    ): Request =>
      new Request(url, { headers: new Headers({ origin, host }) });
    // Intentional alias: localhost URL branch matches same loopback port.
    expect(
      originAllowed(withHeaders("http://localhost:3000", "127.0.0.1:3000")),
    ).toBe(true);
    // Port mismatch on both URL and Host header → reject.
    expect(
      originAllowed(withHeaders("http://127.0.0.1:3000", "127.0.0.1:9999")),
    ).toBe(false);
    // Foreign origin hostname never passes even with a matching Host.
    expect(
      originAllowed(withHeaders("http://evil.example:3000", "evil.example:3000")),
    ).toBe(false);
  });

  it("rejects cross-origin, foreign hosts (rebinding), and missing Origin", () => {
    expect(originAllowed(requestWith("https://evil.example"))).toBe(false);
    expect(originAllowed(requestWith(null))).toBe(false);
    // DNS-rebinding shape: attacker domain Host, loopback resolution is
    // irrelevant — hostname is not a loopback literal.
    expect(
      originAllowed(
        requestWith(
          "http://evil.example:3000",
          "http://evil.example:3000/api/auth/login",
        ),
      ),
    ).toBe(false);
    // Loopback name but a different port than the request host.
    expect(originAllowed(requestWith("http://127.0.0.1:9999"))).toBe(false);
  });
});
