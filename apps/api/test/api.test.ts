import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let store: FileServerStore;
let repoDir: string;
let adminToken: string;
let readToken: string;
let workspaceId: string;
let auditLines: string[] = [];

function gitInit(target: string): void {
  const result = spawnSync("git", ["init", "-q"], {
    cwd: target,
    shell: false,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr}`);
}

async function makeApp(rateLimits?: {
  unauthenticatedPerMinute: number;
  perTokenPerMinute: number;
  analysesPerMinute: number;
}) {
  const config = loadApiConfig({
    CHANGEIMPACT_SERVER_DATA_DIR: dir,
  });
  if (rateLimits !== undefined) {
    (config as { rateLimits: typeof rateLimits }).rateLimits = rateLimits;
  }
  const app = buildApp({
    store,
    config,
    audit: (event) => auditLines.push(JSON.stringify(event)),
  });
  await app.ready();
  return app;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-api-"));
  repoDir = path.join(dir, "repo");
  await fs.mkdir(repoDir, { recursive: true });
  gitInit(repoDir);
  await fs.writeFile(path.join(repoDir, "index.ts"), "export const x = 1;\n", "utf8");
  store = new FileServerStore(dir);
  const meta = await store.init();
  workspaceId = meta.workspaceId;
  adminToken = (
    await store.createToken({
      workspaceId,
      scopes: ["admin", "repo:read"],
      label: "admin",
      expiresAt: null,
    })
  ).rawToken;
  readToken = (
    await store.createToken({
      workspaceId,
      scopes: ["repo:read"],
      label: "reader",
      expiresAt: null,
    })
  ).rawToken;
  auditLines = [];
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("health and readiness", () => {
  it("answers without auth", async () => {
    const app = await makeApp();
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });
    await app.close();
  });
});

describe("authentication and scopes", () => {
  it("401 without token, 401 with bogus token, 403 with insufficient scope", async () => {
    const app = await makeApp();
    const noToken = await app.inject({ method: "GET", url: "/v1/repositories" });
    expect(noToken.statusCode).toBe(401);
    expect(noToken.json()).toMatchObject({
      code: "unauthorized",
      status: 401,
    });
    expect(noToken.headers["content-type"]).toContain(
      "application/problem+json",
    );
    const bogus = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers: { authorization: "Bearer ci_00000000-0000-0000-0000-000000000000.bogus" },
    });
    expect(bogus.statusCode).toBe(401);
    const readerRegister = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${readToken}` },
      payload: { path: repoDir },
    });
    expect(readerRegister.statusCode).toBe(403);
    expect(readerRegister.json()).toMatchObject({ code: "forbidden" });
    await app.close();
  });

  it("auth/me returns identity without any secret", async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body["workspaceId"]).toBe(workspaceId);
    expect(body["scopes"]).toEqual(["repo:read"]);
    expect(JSON.stringify(body)).not.toContain(readToken);
    await app.close();
  });

  it("revoked token is rejected immediately (read-through)", async () => {
    const app = await makeApp();
    const before = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(before.statusCode).toBe(200);
    const tokens = await store.listTokens(workspaceId);
    const reader = tokens.find((t) => t.label === "reader");
    if (reader === undefined) throw new Error("expected reader token");
    await store.revokeToken(workspaceId, reader.tokenId);
    const after = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(after.statusCode).toBe(401);
    await app.close();
  });
});

describe("repository registration", () => {
  it("registers, dedupes, and never exposes the absolute path", async () => {
    const app = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: repoDir },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as Record<string, unknown>;
    expect(body["gitRepositoryId"]).toMatch(/^[a-f0-9]{64}$/u);
    expect(body["displayName"]).toBe("repo");
    expect(body).not.toHaveProperty("canonicalPath");
    expect(created.payload).not.toContain(repoDir);

    const dup = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: repoDir },
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toEqual(body);

    const list = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ repositories: [body] });
    expect(list.payload).not.toContain(repoDir);
    await app.close();
  });

  it("rejects URL paths and non-repositories with typed problems", async () => {
    const app = await makeApp();
    const url = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: "https://github.com/x/y.git" },
    });
    expect(url.statusCode).toBe(400);
    expect(url.json()).toMatchObject({ code: "validation_failed" });
    const notRepo = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: dir },
    });
    expect(notRepo.statusCode).toBe(400);
    expect(notRepo.json()).toMatchObject({ code: "repository_invalid" });
    await app.close();
  });

  it("strict validation rejects unknown fields and bad shapes", async () => {
    const app = await makeApp();
    const unknownField = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: repoDir, evil: true },
    });
    expect(unknownField.statusCode).toBe(400);
    expect(unknownField.json()).toMatchObject({
      code: "validation_failed",
    });
    const missing = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    const body = missing.json() as { errors?: unknown[] };
    expect(Array.isArray(body.errors)).toBe(true);
    await app.close();
  });

  it("workspace isolation: other-workspace records are invisible", async () => {
    const app = await makeApp();
    await store.registerRepository({
      workspaceId: "other-workspace",
      canonicalPath: repoDir,
      canonicalKey: "other-key",
      gitRepositoryId: "e".repeat(64),
      displayName: "foreign",
    });
    const list = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${readToken}` },
    });
    expect(list.json()).toEqual({ repositories: [] });
    await app.close();
  });
});

describe("review regression fixes", () => {
  it("bogus tokens count against the IP rate limit (MEDIUM-1)", async () => {
    const app = await makeApp({
      unauthenticatedPerMinute: 3,
      perTokenPerMinute: 300,
      analysesPerMinute: 30,
    });
    const headers = {
      authorization: "Bearer ci_00000000-0000-0000-0000-000000000000.bogus",
    };
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: "GET",
        url: "/v1/repositories",
        headers,
      });
      expect(res.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "GET",
      url: "/v1/repositories",
      headers,
    });
    expect(limited.statusCode).toBe(429);
    await app.close();
  });

  it("/ready is validate-only: deleted store file yields 503 and is not recreated (MEDIUM-4)", async () => {
    const app = await makeApp();
    await fs.rm(path.join(dir, "tokens.json"));
    const res = await app.inject({ method: "GET", url: "/ready" });
    expect(res.statusCode).toBe(503);
    await expect(fs.stat(path.join(dir, "tokens.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await app.close();
  });

  it("CORS preflight honors the allowlist only", async () => {
    const app = await makeApp();
    const allowedRes = await app.inject({
      method: "OPTIONS",
      url: "/v1/repositories",
      headers: { origin: "http://localhost:3000" },
    });
    expect(allowedRes.statusCode).toBe(204);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe(
      "http://localhost:3000",
    );
    const deniedRes = await app.inject({
      method: "OPTIONS",
      url: "/v1/repositories",
      headers: { origin: "https://evil.example" },
    });
    expect(deniedRes.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });

  it.skipIf(process.platform !== "win32")(
    "junction alias registrations dedupe to the existing record (MEDIUM-6)",
    async () => {
      const app = await makeApp();
      const junction = path.join(dir, "repo-alias");
      await fs.symlink(repoDir, junction, "junction");
      // Alias-first ordering (D3): identity must still dedupe and agree.
      const first = await app.inject({
        method: "POST",
        url: "/v1/repositories",
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { path: junction },
      });
      expect(first.statusCode).toBe(201);
      const alias = await app.inject({
        method: "POST",
        url: "/v1/repositories",
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { path: repoDir },
      });
      expect(alias.statusCode).toBe(200);
      expect(alias.json()).toEqual(first.json());
      await app.close();
    },
  );
});

describe("request protections", () => {
  it("enforces the unauthenticated rate limit with 429 problem", async () => {
    const app = await makeApp({
      unauthenticatedPerMinute: 3,
      perTokenPerMinute: 300,
      analysesPerMinute: 30,
    });
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: "GET", url: "/v1/repositories" });
      expect(res.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "GET",
      url: "/v1/repositories",
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "rate_limited" });
    expect(limited.headers["retry-after"]).toBeDefined();
    await app.close();
  });

  it("rejects excessively nested JSON bodies", async () => {
    const app = await makeApp();
    let nested: unknown = "leaf";
    for (let i = 0; i < 25; i += 1) nested = { a: nested };
    const res = await app.inject({
      method: "POST",
      url: "/v1/repositories",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: nested as never,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "validation_failed" });
    await app.close();
  });

  it("sets security headers and problem content type", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/v1/repositories" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    await app.close();
  });

  it("unknown routes return Problem+JSON 404 without internals", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "not_found", status: 404 });
    expect(res.payload).not.toContain("stack");
    await app.close();
  });
});
