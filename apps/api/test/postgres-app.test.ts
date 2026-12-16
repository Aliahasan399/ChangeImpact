import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PostgresServerStore } from "@changeimpact/postgres-store";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

/**
 * API-over-PostgreSQL smoke (P8-1 review LOW-10): health, readiness,
 * auth, and repository listing through the real Fastify wiring on the
 * Postgres adapter. Skipped without a migrated database URL.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const describePg = DATABASE_URL ? describe : describe.skip;

describePg("buildApp on PostgresServerStore", () => {
  let dir: string;
  let store: PostgresServerStore;

  afterAll(async () => {
    await store?.close();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("serves health/ready/auth/repositories from PostgreSQL", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-pg-app-"));
    store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    const meta = await store.init();
    const token = await store.createToken({
      workspaceId: meta.workspaceId,
      scopes: ["repo:read", "admin"],
      label: "pg-app-smoke",
      expiresAt: null,
    });
    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: dir,
      CHANGEIMPACT_STORAGE: "postgres",
      DATABASE_URL: DATABASE_URL as string,
    });
    const app = buildApp({ store, config });
    try {
      await app.ready();
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({ status: "ok" });

      const ready = await app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({ status: "ready" });

      const unauthenticated = await app.inject({
        method: "GET",
        url: "/v1/auth/me",
      });
      expect(unauthenticated.statusCode).toBe(401);

      // Dual-sink audit (A12): a failed token verification
      // (bogus bearer) lands in AuditEvent.
      const bogus = await app.inject({
        method: "GET",
        url: "/v1/auth/me",
        headers: { authorization: "Bearer ci_bogus.token" },
      });
      expect(bogus.statusCode).toBe(401);
      let auditSeen = false;
      for (let i = 0; i < 50 && !auditSeen; i += 1) {
        const auditEvents = await store.listAuditEvents(20);
        auditSeen = auditEvents.some((e) => e.event === "auth.failure");
        if (!auditSeen) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      expect(auditSeen).toBe(true);

      // Metrics endpoint is served on the API as well.
      const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.body).toContain("changeimpact_http_requests_total");

      const me = await app.inject({
        method: "GET",
        url: "/v1/auth/me",
        headers: { authorization: `Bearer ${token.rawToken}` },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({
        tokenId: token.record.tokenId,
        workspaceId: meta.workspaceId,
      });

      const repositories = await app.inject({
        method: "GET",
        url: "/v1/repositories",
        headers: { authorization: `Bearer ${token.rawToken}` },
      });
      expect(repositories.statusCode).toBe(200);
      expect(Array.isArray(repositories.json().repositories)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
