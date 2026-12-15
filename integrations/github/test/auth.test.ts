import { generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAppJwt } from "../src/jwt.js";
import { InstallationTokenManager } from "../src/token-manager.js";
import { GitHubRestClient } from "../src/client.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const privateKeyPem = privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }) as string;

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(segment, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
}

describe("createAppJwt", () => {
  it("signs RS256 with iat backdated 60s and exp within 10 minutes", () => {
    const now = 1_700_000_000;
    const jwt = createAppJwt({
      appId: "12345",
      privateKeyPem,
      nowSeconds: now,
    });
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    expect(decodeSegment(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeSegment(payload)).toEqual({
      iat: now - 60,
      exp: now + 540,
      iss: "12345",
    });
    const ok = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKeyPem,
      Buffer.from(signature, "base64url"),
    );
    expect(ok).toBe(true);
  });

  it("fails closed on an invalid private key without leaking it", () => {
    expect(() =>
      createAppJwt({ appId: "1", privateKeyPem: "not-a-key-secret-value" }),
    ).toThrowError(
      expect.objectContaining({ code: "github_auth_failed" }),
    );
    try {
      createAppJwt({ appId: "1", privateKeyPem: "not-a-key-secret-value" });
    } catch (error) {
      expect(String(error)).not.toContain("not-a-key-secret-value");
    }
  });
});

describe("InstallationTokenManager", () => {
  it("mints a narrowed token, caches it, and refreshes near expiry", async () => {
    let nowMs = 1_700_000_000_000;
    const calls: Array<{ url: string; body: unknown; auth: string }> = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      calls.push({
        url: String(url),
        body: JSON.parse(String(init.body)) as unknown,
        auth: headers["authorization"] ?? "",
      });
      const expires = new Date(nowMs + 60 * 60 * 1000).toISOString();
      return new Response(
        JSON.stringify({ token: "ghs_test_token_value", expires_at: expires }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });
    const manager = new InstallationTokenManager({
      appId: "99",
      privateKeyPem,
      fetchFn: fetchFn as unknown as typeof fetch,
      nowFn: () => nowMs,
    });
    const first = await manager.getToken(7, 42);
    const second = await manager.getToken(7, 42);
    expect(first).toBe("ghs_test_token_value");
    expect(second).toBe(first);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(calls[0]?.url).toBe(
      "https://api.github.com/app/installations/7/access_tokens",
    );
    expect(calls[0]?.body).toEqual({
      repository_ids: [42],
      permissions: {
        pull_requests: "read",
        issues: "write",
        checks: "write",
      },
    });
    // JWT presented as App auth (not the installation token itself).
    const jwtPayload = decodeSegment((calls[0]?.auth ?? "").replace(/^Bearer\s+/u, "").split(".")[1] ?? "");
    expect(jwtPayload["iss"]).toBe("99");

    nowMs += 56 * 60 * 1000; // inside the 5-minute refresh margin
    await manager.getToken(7, 42);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("dedupes concurrent mints and classifies failures", async () => {
    let calls = 0;
    const slowFetch = vi.fn(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(
        JSON.stringify({
          token: "tok",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        { status: 201 },
      );
    });
    const manager = new InstallationTokenManager({
      appId: "99",
      privateKeyPem,
      fetchFn: slowFetch as unknown as typeof fetch,
    });
    const [a, b] = await Promise.all([
      manager.getToken(1, 2),
      manager.getToken(1, 2),
    ]);
    expect(a).toBe(b);
    expect(calls).toBe(1);

    const forbidden = new InstallationTokenManager({
      appId: "99",
      privateKeyPem,
      fetchFn: (async () =>
        new Response("{}", { status: 403 })) as unknown as typeof fetch,
    });
    await expect(forbidden.getToken(1, 2)).rejects.toMatchObject({
      code: "github_installation_suspended",
    });

    const nullBody = new InstallationTokenManager({
      appId: "99",
      privateKeyPem,
      fetchFn: (async () =>
        new Response("null", { status: 201 })) as unknown as typeof fetch,
    });
    await expect(nullBody.getToken(1, 2)).rejects.toMatchObject({
      code: "github_token_invalid",
    });

    const malformed = new InstallationTokenManager({
      appId: "99",
      privateKeyPem,
      fetchFn: (async () =>
        new Response(JSON.stringify({ nope: true }), {
          status: 201,
        })) as unknown as typeof fetch,
    });
    await expect(malformed.getToken(1, 2)).rejects.toMatchObject({
      code: "github_token_invalid",
    });
  });
});

describe("GitHubRestClient", () => {
  it("retries idempotent requests on rate limit, never non-idempotent ones", async () => {
    let count = 0;
    const sleepFn = vi.fn(async () => undefined);
    const fetchFn = vi.fn(async () => {
      count += 1;
      if (count === 1) {
        return new Response("{}", {
          status: 403,
          headers: { "retry-after": "0", "x-ratelimit-remaining": "0" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const client = new GitHubRestClient({
      tokenProvider: async () => "tok",
      fetchFn: fetchFn as unknown as typeof fetch,
      sleepFn,
    });
    await expect(
      client.request("GET", "/repos/o/r/pulls/1", { idempotent: true }),
    ).resolves.toEqual({ ok: true });
    expect(count).toBe(2);

    const strict = new GitHubRestClient({
      tokenProvider: async () => "tok",
      fetchFn: (async () =>
        new Response("{}", {
          status: 403,
          headers: { "retry-after": "0" },
        })) as unknown as typeof fetch,
      sleepFn,
    });
    await expect(strict.request("POST", "/x", { body: {} })).rejects.toMatchObject({
      code: "github_secondary_rate_limited",
    });
  });

  it("does not misclassify a plain 403 (with rate-limit headers) as rate-limited", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 3000);
    const client = new GitHubRestClient({
      tokenProvider: async () => "tok",
      fetchFn: (async () =>
        new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4999",
            "x-ratelimit-reset": reset,
          },
        })) as unknown as typeof fetch,
      sleepFn: async () => {
        throw new Error("must not sleep/retry a plain 403");
      },
    });
    await expect(
      client.request("GET", "/repos/o/r/pulls/1", { idempotent: true }),
    ).rejects.toMatchObject({ code: "github_forbidden" });
  });

  it("classifies 403+Retry-After as secondary rate limit", async () => {
    const client = new GitHubRestClient({
      tokenProvider: async () => "tok",
      fetchFn: (async () =>
        new Response("{}", {
          status: 403,
          headers: { "retry-after": "5", "x-ratelimit-remaining": "4999" },
        })) as unknown as typeof fetch,
    });
    await expect(client.request("GET", "/x")).rejects.toMatchObject({
      code: "github_secondary_rate_limited",
    });
  });

  it("rejects dot-segment and backslash API paths", async () => {
    const client = new GitHubRestClient({ tokenProvider: async () => "tok" });
    await expect(client.request("GET", "/%2e%2e/user")).rejects.toMatchObject({
      code: "github_config_invalid",
    });
    await expect(client.request("GET", "/a/../b")).rejects.toMatchObject({
      code: "github_config_invalid",
    });
    await expect(client.request("GET", "/a\\b")).rejects.toMatchObject({
      code: "github_config_invalid",
    });
  });

  it("pins host/version headers and validates paths", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const client = new GitHubRestClient({
      tokenProvider: async () => "tok",
      fetchFn: (async (url: string, init: RequestInit) => {
        seen.push({ url: String(url), headers: init.headers as Record<string, string> });
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    await client.request("GET", "/repos/o/r");
    expect(seen[0]?.url).toBe("https://api.github.com/repos/o/r");
    expect(seen[0]?.headers["x-github-api-version"]).toBe("2022-11-28");
    await expect(client.request("GET", "https://evil.example/x")).rejects.toMatchObject({
      code: "github_config_invalid",
    });
  });
});
