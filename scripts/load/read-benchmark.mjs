#!/usr/bin/env node
/* global process, setTimeout, fetch */
/**
 * P8-10 PostgreSQL-backed mixed read benchmark (ADR-035 R-J/A15).
 *
 * Requires a FRESH migrated PostgreSQL database (empty analysis_runs table)
 * in DATABASE_URL. Seeds a deterministic dataset through PostgresServerStore,
 * starts the real Fastify API in-process over loopback HTTP on an ephemeral
 * port, and drives an open-loop mixed read workload at the configured RPS.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node scripts/load/read-benchmark.mjs
 * Env overrides:
 *   CHANGEIMPACT_BENCH_DURATION_SECONDS (default 20)
 *   CHANGEIMPACT_BENCH_RPS (default 50)
 *   CHANGEIMPACT_BENCH_RUNS (default 300)
 *   CHANGEIMPACT_BENCH_REPOSITORIES (default 20)
 *   CHANGEIMPACT_BENCH_ARTIFACTS_DIR (default fresh temp dir)
 *
 * Exits non-zero when errorRate > 0, achieved p95 >= 300 ms, or the schedule
 * cannot complete. Writes one JSON result object to stdout.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { buildApp, loadApiConfig } from "../../apps/api/dist/index.js";
import { PostgresServerStore } from "../../packages/postgres-store/dist/index.js";
import { resolveScanConfig } from "../../packages/core/dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const databaseUrl = process.env["DATABASE_URL"];
if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  process.stderr.write("read-benchmark: DATABASE_URL is required\n");
  process.exit(2);
}

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  if (!/^\d+$/u.test(raw)) {
    process.stderr.write(`read-benchmark: ${name} must be an integer\n`);
    process.exit(2);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    process.stderr.write(`read-benchmark: ${name} must be ${min}..${max}\n`);
    process.exit(2);
  }
  return value;
}

const durationSeconds = intEnv("CHANGEIMPACT_BENCH_DURATION_SECONDS", 20, 5, 120);
const targetRps = intEnv("CHANGEIMPACT_BENCH_RPS", 50, 10, 200);
const runCount = intEnv("CHANGEIMPACT_BENCH_RUNS", 300, 20, 2000);
const repositoryCount = intEnv("CHANGEIMPACT_BENCH_REPOSITORIES", 20, 1, 100);
// API limit is 300 req/min/token. Rotate enough tokens that the worst-case
// 60-second window (including 30 warm-up requests) stays below ~250/token
// even for overridden RPS/duration values; the default 50 RPS needs >= 16.
const tokenCount = Math.max(
  16,
  Math.ceil((targetRps * Math.min(durationSeconds, 60) + 30) / 250),
);

function sha(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const impactTemplate = await fs.readFile(
  path.join(root, "fixtures/fixture-e/expected-impact-report.json"),
  "utf8",
);
const changeTemplate = await fs.readFile(
  path.join(root, "fixtures/fixture-c/expected-change-report.json"),
  "utf8",
);
const substitute = (text) =>
  text
    .replaceAll("ANALYSIS_ID", "a".repeat(64))
    .replaceAll("REPOSITORY_ID", "b".repeat(64))
    .replaceAll("ARTIFACT_DIGEST", "c".repeat(64))
    .replaceAll("GIT_VERSION", "2.55.0");
const impactText = substitute(impactTemplate);
const changeText = substitute(changeTemplate);
const impactJson = JSON.parse(impactText);
const findingId = impactJson.findings[0]?.id;
const evidenceId = impactJson.evidence[0]?.id;
if (typeof findingId !== "string" || typeof evidenceId !== "string") {
  process.stderr.write("read-benchmark: golden fixture is missing finding/evidence ids\n");
  process.exit(2);
}

const artifactsDir =
  process.env["CHANGEIMPACT_BENCH_ARTIFACTS_DIR"] ??
  (await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-load-artifacts-")));
const ownsArtifactsDir = process.env["CHANGEIMPACT_BENCH_ARTIFACTS_DIR"] === undefined;
await fs.mkdir(artifactsDir, { recursive: true });

const store = new PostgresServerStore({
  connectionString: databaseUrl,
  dataDir: artifactsDir,
});
let app;
let appUrl;
let exitCode = 0;
try {
  const meta = await store.init();
  const workspaceId = meta.workspaceId;
  await store.validateReady();
  const existing = await store.listRunsPage(workspaceId, { limit: 1 });
  if (existing.runs.length > 0) {
    throw new Error(
      "benchmark database must be fresh/migrated with no analysis runs (create a new database)",
    );
  }

  const seedStarted = performance.now();
  const repositoryIds = [];
  for (let i = 0; i < repositoryCount; i += 1) {
    const suffix = String(i + 1).padStart(2, "0");
    const registered = await store.registerRepository({
      workspaceId,
      canonicalPath: `/bench/repos/repo-${suffix}`,
      canonicalKey: `bench-repo-${suffix}-${sha(`bench-repo-${suffix}`).slice(0, 12)}`,
      gitRepositoryId: sha(`bench-git-repo-${suffix}`),
      displayName: `bench-repo-${suffix}`,
    });
    repositoryIds.push(registered.record.id);
  }

  const tokens = [];
  for (let i = 0; i < tokenCount; i += 1) {
    const created = await store.createToken({
      workspaceId,
      scopes: ["repo:read", "report:read"],
      label: `bench-reader-${i + 1}`,
      expiresAt: null,
    });
    tokens.push(created.rawToken);
  }

  const summary = {
    findingCount: impactJson.findings.length,
    evidenceCount: impactJson.evidence.length,
    gapCount: impactJson.gaps?.length ?? 0,
    recommendationCount: impactJson.recommendations?.length ?? 0,
    testGapCount: impactJson.testGaps?.length ?? 0,
    riskAssessmentCount: impactJson.riskAssessments?.length ?? 0,
  };
  const runIds = [];
  for (let i = 0; i < runCount; i += 1) {
    const repoId = repositoryIds[i % repositoryIds.length];
    const repoIndex = i % repositoryIds.length;
    const gitRepositoryId = sha(`bench-git-repo-${String(repoIndex + 1).padStart(2, "0")}`);
    const created = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repoId,
      gitRepositoryId,
      base: "1".repeat(40),
      head: "2".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha(`bench-request-${i}`),
      idempotencyKeyHash: sha(`bench-idempotency-${i}`),
      effectiveScanConfig: resolveScanConfig({}),
    });
    const runId = created.record.id;
    await store.transitionRun(workspaceId, runId, "running");
    await store.saveReports(runId, impactText, changeText);
    await store.transitionRun(workspaceId, runId, "completed", {
      completedAt: new Date("2026-12-17T00:00:00.000Z").toISOString(),
      analysisId: "a".repeat(64),
      partial: false,
      summary,
    });
    runIds.push(runId);
  }
  const seedMs = performance.now() - seedStarted;

  const config = loadApiConfig({
    ...process.env,
    CHANGEIMPACT_STORAGE: "postgres",
    DATABASE_URL: databaseUrl,
    CHANGEIMPACT_SERVER_DATA_DIR: artifactsDir,
    CHANGEIMPACT_SERVER_HOST: "127.0.0.1",
  });
  app = buildApp({ store, config: { ...config, port: 0 }, audit: () => undefined });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("could not determine benchmark server port");
  }
  appUrl = `http://127.0.0.1:${address.port}`;

  const endpoints = [
    { name: "runs-list", weight: 20, url: () => "/v1/analyses?limit=50" },
    { name: "runs-list-completed", weight: 5, url: () => "/v1/analyses?limit=50&status=completed" },
    { name: "run-detail", weight: 15, url: (runId) => `/v1/analyses/${runId}` },
    { name: "findings-list", weight: 20, url: (runId) => `/v1/analyses/${runId}/findings?limit=20` },
    {
      name: "finding-detail",
      weight: 15,
      url: (runId) => `/v1/analyses/${runId}/findings/${findingId}`,
    },
    {
      name: "evidence-detail",
      weight: 5,
      url: (runId) => `/v1/analyses/${runId}/evidence/${evidenceId}`,
    },
    { name: "report-json", weight: 5, url: (runId) => `/v1/analyses/${runId}/report?format=json` },
    { name: "report-md", weight: 10, url: (runId) => `/v1/analyses/${runId}/report?format=md` },
    { name: "report-html", weight: 5, url: (runId) => `/v1/analyses/${runId}/report?format=html` },
  ];
  const totalWeight = endpoints.reduce((sum, endpoint) => sum + endpoint.weight, 0);
  if (totalWeight !== 100) throw new Error("endpoint weights must sum to 100");

  // Deterministic LCG for reproducible workload mix and run selection.
  let state = 0x9e3779b9;
  const nextRandom = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const pickEndpoint = () => {
    const value = nextRandom() % totalWeight;
    let cumulative = 0;
    for (const endpoint of endpoints) {
      cumulative += endpoint.weight;
      if (value < cumulative) return endpoint;
    }
    return endpoints[endpoints.length - 1];
  };

  async function requestRead(index) {
    const endpoint = pickEndpoint();
    const runId = runIds[nextRandom() % runIds.length];
    const token = tokens[index % tokens.length];
    const started = performance.now();
    let status;
    try {
      const response = await fetch(`${appUrl}${endpoint.url(runId)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      status = response.status;
      await response.arrayBuffer();
    } catch {
      status = 0;
    }
    return {
      endpoint: endpoint.name,
      status,
      latencyMs: performance.now() - started,
    };
  }

  // Warm-up (not counted): fill keep-alive connections and warm statement paths.
  for (let i = 0; i < 30; i += 1) {
    const warm = await requestRead(i);
    if (warm.status !== 200) {
      throw new Error(`warm-up request failed with status ${warm.status} (${warm.endpoint})`);
    }
  }
  state = 0x9e3779b9;

  const totalRequests = Math.round(targetRps * durationSeconds);
  const results = [];
  const pending = [];
  const loadStarted = performance.now();
  for (let i = 0; i < totalRequests; i += 1) {
    const due = loadStarted + (i * 1000) / targetRps;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    pending.push(
      requestRead(i).then((result) => {
        results.push(result);
      }),
    );
  }
  await Promise.all(pending);
  const elapsedSeconds = (performance.now() - loadStarted) / 1000;

  const latencies = results.map((result) => result.latencyMs).sort((a, b) => a - b);
  const statusCounts = {};
  const endpointLatencies = {};
  let errors = 0;
  for (const result of results) {
    statusCounts[String(result.status)] = (statusCounts[String(result.status)] ?? 0) + 1;
    (endpointLatencies[result.endpoint] ??= []).push(result.latencyMs);
    if (result.status !== 200) errors += 1;
  }
  const sumLatency = latencies.reduce((sum, value) => sum + value, 0);
  const p50 = percentile(latencies, 0.5);
  const p95 = percentile(latencies, 0.95);
  const p99 = percentile(latencies, 0.99);
  const errorRate = results.length === 0 ? 1 : errors / results.length;
  const achievedRps = elapsedSeconds > 0 ? results.length / elapsedSeconds : 0;
  const endpointSummary = {};
  for (const name of Object.keys(endpointLatencies).sort()) {
    const values = endpointLatencies[name].sort((a, b) => a - b);
    endpointSummary[name] = {
      requests: values.length,
      p50Ms: round(percentile(values, 0.5)),
      p95Ms: round(percentile(values, 0.95)),
      p99Ms: round(percentile(values, 0.99)),
    };
  }

  const report = {
    schemaVersion: "changeimpact-read-benchmark@1",
    dataset: {
      repositories: repositoryCount,
      runs: runCount,
      tokens: tokenCount,
      findingsPerRun: summary.findingCount,
      evidencePerRun: summary.evidenceCount,
      impactReportBytes: Buffer.byteLength(impactText, "utf8"),
      changeReportBytes: Buffer.byteLength(changeText, "utf8"),
      artifactBytesTotal: runCount * (Buffer.byteLength(impactText, "utf8") + Buffer.byteLength(changeText, "utf8")),
      seedMs: round(seedMs, 1),
    },
    workload: {
      targetRps,
      durationSeconds,
      totalRequests: results.length,
      achievedRps: round(achievedRps, 2),
      elapsedSeconds: round(elapsedSeconds, 2),
      mixPercent: Object.fromEntries(endpoints.map((endpoint) => [endpoint.name, endpoint.weight])),
    },
    results: {
      p50Ms: round(p50),
      p95Ms: round(p95),
      p99Ms: round(p99),
      meanMs: round(results.length === 0 ? 0 : sumLatency / results.length),
      maxMs: round(Math.max(0, ...latencies)),
      errorRate: round(errorRate, 6),
      errors,
      statusCounts,
      endpoints: endpointSummary,
    },
    acceptance: {
      thresholdP95Ms: 300,
      p95Under300Ms: p95 < 300,
      zeroErrors: errors === 0,
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      transport: "HTTP loopback to real Fastify app (in-process) with PostgreSQL store",
    },
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (errors > 0 || p95 >= 300) {
    exitCode = 1;
  }
} catch (error) {
  process.stderr.write(
    `read-benchmark: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  exitCode = 1;
} finally {
  if (app !== undefined) await app.close().catch(() => undefined);
  await store.close().catch(() => undefined);
  if (ownsArtifactsDir) {
    await fs.rm(artifactsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}
process.exitCode = exitCode;
