import { createHash, timingSafeEqual } from "node:crypto";
import pino, { type Logger } from "pino";
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";

/**
 * Observability primitives (ADR-035 R-F/A11/A12): Pino JSON logs with
 * central redaction, low-cardinality prom-client metrics, and a
 * metrics-text handler with optional bearer protection. No external
 * telemetry sink — export surfaces only.
 */

/** Central redaction list: paths covering tokens, keys, secrets,
 * signatures, connection strings, cookies and raw payloads. */
export const REDACT_PATHS: readonly string[] = [
  "req.headers.authorization",
  "headers.authorization",
  "authorization",
  "req.headers.cookie",
  "headers.cookie",
  "cookie",
  // Root-level forms (pino wildcards match exactly one nesting level).
  "rawToken",
  "secretHash",
  "secret",
  "password",
  "token",
  "privateKey",
  "privateKeyPem",
  "signature",
  "cursorKey",
  "databaseUrl",
  "connectionString",
  "DATABASE_URL",
  "REDIS_URL",
  "apiKey",
  "*.rawToken",
  "*.secretHash",
  "*.secret",
  "*.password",
  "*.token",
  "*.privateKey",
  "*.privateKeyPem",
  "*.signature",
  "*.cursorKey",
  "*.databaseUrl",
  "*.connectionString",
  "*.DATABASE_URL",
  "*.REDIS_URL",
  "*.apiKey",
  "payload",
  "body",
];

export interface LoggerOptions {
  name: string;
  level?: string;
  bindings?: Record<string, unknown>;
}

export function createLogger(options: LoggerOptions): Logger {
  const logger = pino({
    name: options.name,
    level: options.level ?? process.env["CHANGEIMPACT_LOG_LEVEL"] ?? "info",
    base: { service: options.name },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: "[redacted]" },
  });
  return options.bindings !== undefined
    ? logger.child(options.bindings)
    : logger;
}

export function createAuditEmitter(
  logger: Logger,
): (event: Record<string, unknown>) => void {
  return (event: Record<string, unknown>): void => {
    const { event: name, ...fields } = event;
    logger.info({ audit: true, event: name, ...fields }, "audit");
  };
}

export interface Metrics {
  registry: Registry;
  httpRequests: Counter<"method" | "route" | "status_class">;
  httpDuration: Histogram<"method" | "route">;
  jobs: Counter<"queue" | "outcome">;
  analysisRuns: Counter<"outcome">;
  errors: Counter<"category">;
  outboxUnpublished: Gauge<"service">;
  render: () => Promise<string>;
  contentType: string;
}

export function createMetrics(service: string): Metrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry });
  const httpRequests = new Counter({
    name: "changeimpact_http_requests_total",
    help: "HTTP requests by method, route template, and status class.",
    labelNames: ["method", "route", "status_class"] as const,
    registers: [registry],
  });
  const httpDuration = new Histogram({
    name: "changeimpact_http_request_duration_seconds",
    help: "HTTP request duration by method and route template.",
    labelNames: ["method", "route"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  });
  const jobs = new Counter({
    name: "changeimpact_jobs_total",
    help: "Queue jobs processed by queue and outcome.",
    labelNames: ["queue", "outcome"] as const,
    registers: [registry],
  });
  const analysisRuns = new Counter({
    name: "changeimpact_analysis_runs_total",
    help: "Analysis runs by terminal outcome.",
    labelNames: ["outcome"] as const,
    registers: [registry],
  });
  const errors = new Counter({
    name: "changeimpact_errors_total",
    help: "Errors by fixed category (never free-form codes).",
    labelNames: ["category"] as const,
    registers: [registry],
  });
  const outboxUnpublished = new Gauge({
    name: "changeimpact_outbox_unpublished",
    help: "Unpublished outbox rows last observed by the relay.",
    labelNames: ["service"] as const,
    registers: [registry],
  });
  return {
    registry,
    httpRequests,
    httpDuration,
    jobs,
    analysisRuns,
    errors,
    outboxUnpublished,
    render: () => registry.metrics(),
    contentType: registry.contentType,
  };
}

/** Route-template normalization for bounded metric labels. */
export function routeTemplate(raw: string | undefined): string {
  if (raw === undefined || raw.length === 0) return "unknown";
  return raw
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "/:id")
    .replace(/\/\d+(?=\/|$)/gu, "/:n");
}

export function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

/** Check an optional bearer token without leaking timing length. */
export function metricsAuthorized(
  header: string | undefined,
  expectedToken: string | undefined,
): boolean {
  if (expectedToken === undefined || expectedToken.length === 0) return true;
  if (header === undefined) return false;
  const match = /^Bearer\s+(.+)$/iu.exec(header);
  if (match === null) return false;
  const digest = (value: string): Buffer =>
    createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(match[1] ?? ""), digest(expectedToken));
}
