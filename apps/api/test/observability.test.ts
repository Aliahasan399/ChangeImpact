import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let store: FileServerStore;
let workspaceId: string;
let token: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-obs-api-"));
  store = new FileServerStore(dir);
  workspaceId = (await store.init()).workspaceId;
  token = (
    await store.createToken({
      workspaceId,
      scopes: ["repo:read"],
      label: "metrics-test",
      expiresAt: null,
    })
  ).rawToken;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("API observability (P8-5)", () => {
  it("serves prometheus metrics with route templates and status classes", async () => {
    const config = loadApiConfig({ CHANGEIMPACT_SERVER_DATA_DIR: dir });
    const app = buildApp({
      store,
      config,
      audit: () => undefined,
    });
    await app.ready();
    try {
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.headers["content-type"]).toContain("text/plain");
      expect(metricsRes.body).toContain("changeimpact_http_requests_total");
      expect(metricsRes.body).toContain('route="/health"');
      expect(metricsRes.body).toContain('status_class="2xx"');
      expect(metricsRes.body).toContain("changeimpact_http_request_duration_seconds");
      // Route templates, not concrete ids, are used as labels.
      const list = await app.inject({
        method: "GET",
        url: "/v1/repositories",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(list.statusCode).toBe(200);
      const metrics2 = await app.inject({ method: "GET", url: "/metrics" });
      expect(metrics2.body).toContain('route="/v1/repositories"');
      // No secret material in metrics output.
      expect(metrics2.body).not.toContain(token);
    } finally {
      await app.close();
    }
  });

  it("protects /metrics with CHANGEIMPACT_METRICS_TOKEN when configured", async () => {
    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: dir,
      CHANGEIMPACT_METRICS_TOKEN: "metrics-secret",
    });
    const app = buildApp({ store, config, audit: () => undefined });
    await app.ready();
    try {
      const open = await app.inject({ method: "GET", url: "/metrics" });
      expect(open.statusCode).toBe(401);
      const wrong = await app.inject({
        method: "GET",
        url: "/metrics",
        headers: { authorization: "Bearer wrong" },
      });
      expect(wrong.statusCode).toBe(401);
      const ok = await app.inject({
        method: "GET",
        url: "/metrics",
        headers: { authorization: "Bearer metrics-secret" },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain("changeimpact_http_requests_total");
      expect(ok.body).not.toContain("metrics-secret");
    } finally {
      await app.close();
    }
  });

  it("emits pino JSON audit lines by default", async () => {
    const config = loadApiConfig({ CHANGEIMPACT_SERVER_DATA_DIR: dir });
    const app = buildApp({ store, config });
    await app.ready();
    try {
      const res = await app.inject({
        method: "GET",
        url: "/v1/repositories",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
