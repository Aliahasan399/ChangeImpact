import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import pino from "pino";
import {
  REDACT_PATHS,
  createAuditEmitter,
  createLogger,
  createMetrics,
  metricsAuthorized,
  routeTemplate,
  statusClass,
} from "../src/index.js";

describe("observability primitives (P8-5)", () => {
  it("redacts tokens, secrets, signatures and connection strings", () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const logger = pino(
      {
        redact: { paths: [...REDACT_PATHS], censor: "[redacted]" },
      },
      stream,
    );
    logger.info(
      {
        rawToken: "ci_secret-token-value",
        nested: { secret: "top-secret", password: "pw" },
        headers: { authorization: "Bearer abc", cookie: "sid=1" },
        databaseUrl: "postgresql://u:p@host/db",
        event: "safe",
        runId: "r-1",
      },
      "test",
    );
    const text = lines.join("");
    expect(text).not.toContain("ci_secret-token-value");
    expect(text).not.toContain("top-secret");
    expect(text).not.toContain("postgresql://u:p@host/db");
    expect(text).not.toContain("Bearer abc");
    expect(text).toContain("[redacted]");
    expect(text).toContain("r-1");
  });

  it("createLogger deep-scrubs nested objects, arrays, headers and path keys (F3)", () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const logger = createLogger({
      name: "scrub-test",
      level: "info",
      destination: stream,
    });
    logger.info(
      {
        x: { y: { rawToken: "deep-token-value" } },
        list: [{ secret: "array-secret" }],
        headers: {
          "x-api-key": "header-key-value",
          "set-cookie": "sid=deep-cookie",
          authorization: "Bearer deep-bearer",
        },
        accessToken: "at-value",
        clientSecret: "cs-value",
        canonicalPath: "/home/user/secret-repo",
        nested: { payload: "raw-payload-value", ok: "visible-ok" },
      },
      "message",
    );
    const text = lines.join("");
    for (const leak of [
      "deep-token-value",
      "array-secret",
      "header-key-value",
      "sid=deep-cookie",
      "Bearer deep-bearer",
      "at-value",
      "cs-value",
      "/home/user/secret-repo",
      "raw-payload-value",
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(text).toContain("visible-ok");
    expect(text).toContain("scrub-test");
  });

  it("createAuditEmitter emits audit JSON through pino", () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk));
        callback();
      },
    });
    const logger = pino({ level: "info" }, stream);
    const emit = createAuditEmitter(logger);
    emit({ event: "analysis.created", runId: "abc", rawToken: "nope" });
    const parsed = JSON.parse(lines.join("").trim()) as Record<string, unknown>;
    expect(parsed["audit"]).toBe(true);
    expect(parsed["event"]).toBe("analysis.created");
    expect(parsed["runId"]).toBe("abc");
  });

  it("exposes low-cardinality metrics with route templates", async () => {
    const metrics = createMetrics("api-test");
    metrics.httpRequests.inc({
      method: "GET",
      route: routeTemplate("/api/v1?x=1"),
      status_class: statusClass(204),
    });
    const text = await metrics.render();
    expect(text).toContain("changeimpact_http_requests_total");
    expect(text).toContain("status_class=\"2xx\"");
    expect(text).toContain("service=\"api-test\"");
    expect(routeTemplate("/v1/analyses/123e4567-e89b-42d3-a456-426614174000/events")).toBe(
      "/v1/analyses/:id/events",
    );
    expect(routeTemplate("/v1/items/42")).toBe("/v1/items/:n");
    expect(routeTemplate(undefined)).toBe("unknown");
    expect(statusClass(404)).toBe("4xx");
    expect(statusClass(503)).toBe("5xx");
  });

  it("metricsAuthorized handles open mode and bearer tokens", () => {
    expect(metricsAuthorized(undefined, undefined)).toBe(true);
    expect(metricsAuthorized(undefined, "tok")).toBe(false);
    expect(metricsAuthorized("Bearer wrong", "tok")).toBe(false);
    expect(metricsAuthorized("Bearer tok", "tok")).toBe(true);
    expect(metricsAuthorized("Basic tok", "tok")).toBe(false);
  });

  it("createLogger supports level and bindings", () => {
    const logger = createLogger({
      name: "unit-test-logger",
      level: "silent",
      bindings: { workerId: "w-1" },
    });
    expect(typeof logger.info).toBe("function");
    expect(logger.level).toBe("silent");
  });
});
