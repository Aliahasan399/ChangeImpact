#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AnalysisService,
  GitHubDispatcher,
  loadApiConfig,
} from "@changeimpact/api";
import {
  ANALYSIS_QUEUE,
  GITHUB_QUEUE,
  SCHEDULER_QUEUE,
  OutboxRelay,
  PostgresServerStore,
  createRedisConnection,
} from "@changeimpact/postgres-store";
import {
  createAuditEmitter,
  createLogger,
  createMetrics,
  metricsAuthorized,
} from "@changeimpact/observability";
import { Queue, Worker } from "bullmq";

/**
 * BullMQ worker (ADR-035 R-D/A1/A2): consumes the transactional
 * outbox via its own relay, executes claimed analysis runs, and
 * processes GitHub deliveries with DB-CAS claims. PostgreSQL is
 * required; Redis is transport only (the DB inbox/outbox remain
 * authoritative). A repeatable 60s scanner job is the DB-truth
 * backstop for due waits/retries/publications and expired leases.
 */

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  if (!/^\d+$/u.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

export async function main(): Promise<number> {
  let config;
  try {
    config = loadApiConfig();
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  if (config.storage !== "postgres" || config.databaseUrl === undefined) {
    process.stderr.write(
      `${JSON.stringify({ event: "worker.config_error", message: "Worker requires CHANGEIMPACT_STORAGE=postgres with DATABASE_URL." })}\n`,
    );
    return 2;
  }
  const analysisConcurrency = parseBoundedInt(
    process.env["CHANGEIMPACT_WORKER_ANALYSIS_CONCURRENCY"],
    config.maxConcurrentAnalyses,
    1,
    16,
  );
  const githubConcurrency = parseBoundedInt(
    process.env["CHANGEIMPACT_WORKER_GITHUB_CONCURRENCY"],
    2,
    1,
    16,
  );
  const workerPort = parseBoundedInt(
    process.env["WORKER_PORT"],
    9090,
    1,
    65_535,
  );
  if (
    analysisConcurrency === null ||
    githubConcurrency === null ||
    workerPort === null
  ) {
    process.stderr.write(
      `${JSON.stringify({ event: "worker.config_error", message: "Invalid worker concurrency/port environment." })}\n`,
    );
    return 2;
  }
  // Deviation from ADR-035 A1's boot validation, recorded: analysis
  // and github run in separate BullMQ pools/connections, so a github
  // job awaiting analysis terminal state cannot starve analysis
  // slots — the analysis > github rule is unnecessary here.
  const workerHost = process.env["WORKER_HOST"] ?? "127.0.0.1";
  const workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
  const logger = createLogger({ name: "worker", bindings: { workerId } });
  const baseAudit = createAuditEmitter(logger);
  const metrics = createMetrics("worker");

  const store = new PostgresServerStore({
    connectionString: config.databaseUrl,
    dataDir: config.dataDir,
  });
  try {
    await store.init();
    await fs.mkdir(config.dataDir, { recursive: true });
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    await store.close().catch(() => undefined);
    return 2;
  }

  // Dual-sink audit (A12): the worker's security-relevant events
  // (publish give-ups) also land in AuditEvent alongside Pino stdout.
  const audit = (event: Record<string, unknown>): void => {
    baseAudit(event);
    const name = typeof event["event"] === "string" ? event["event"] : "";
    // Low-cardinality run outcome counter (A11).
    if (name === "analysis.completed") {
      metrics.analysisRuns.inc({ outcome: "completed" });
    } else if (name === "analysis.failed") {
      metrics.analysisRuns.inc({ outcome: "failed" });
    } else if (name === "analysis.cancelled") {
      metrics.analysisRuns.inc({ outcome: "cancelled" });
    }
    if (name === "github.publish_failed") {
      const data: Record<string, unknown> = {};
      for (const key of ["code", "attempts", "final"]) {
        if (event[key] !== undefined) data[key] = event[key];
      }
      void store
        .recordAuditEvent({
          event: name,
          workspaceId:
            typeof event["workspaceId"] === "string"
              ? event["workspaceId"]
              : null,
          actor: "worker",
          subjectId:
            typeof event["deliveryId"] === "string"
              ? event["deliveryId"]
              : null,
          ...(Object.keys(data).length > 0 ? { data } : {}),
        })
        .catch(() => {
          metrics.errors.inc({ category: "audit_sink_failed" });
        });
    }
  };

  const redisUrl = config.redisUrl ?? "redis://127.0.0.1:6379";
  const relayConnection = createRedisConnection(redisUrl);
  const analysisConnection = createRedisConnection(redisUrl);
  const githubConnection = createRedisConnection(redisUrl);
  const schedulerConnection = createRedisConnection(redisUrl);
  const queueConnection = createRedisConnection(redisUrl);

  const relay = new OutboxRelay(store, relayConnection, {
    onError: (error: unknown) => {
      logger.error(
        { event: "outbox.relay_error", errorName: error instanceof Error ? error.name : "unknown" },
        "relay error",
      );
      metrics.errors.inc({ category: "relay_error" });
    },
    onLag: (unpublished: number) => {
      metrics.outboxUnpublished.set({ service: "worker" }, unpublished);
    },
  });
  const analysisService = new AnalysisService(
    store,
    analysisConcurrency,
    audit,
    { queueMode: true },
  );
  const githubDispatcher =
    config.github !== undefined
      ? new GitHubDispatcher(store, analysisService, config.github, audit, {})
      : undefined;
  const githubQueue = new Queue(GITHUB_QUEUE, {
    connection: queueConnection,
  });
  const analysisQueue = new Queue(ANALYSIS_QUEUE, {
    connection: queueConnection,
  });
  const schedulerQueue = new Queue(SCHEDULER_QUEUE, {
    connection: queueConnection,
  });

  const analysisWorker = new Worker(
    ANALYSIS_QUEUE,
    async (job) => {
      const data = job.data as { runId?: string; workspaceId?: string };
      if (
        typeof data.runId !== "string" ||
        typeof data.workspaceId !== "string"
      ) {
        return;
      }
      await analysisService.executeClaimedRun(
        data.workspaceId,
        data.runId,
        workerId,
      );
    },
    {
      connection: analysisConnection,
      concurrency: analysisConcurrency,
      lockDuration: 120_000,
    },
  );
  // Scheduler queue (P8-6 review): scanner + retention run on every
  // worker regardless of GitHub configuration, on their OWN queue —
  // the GitHub queue is consumed only by GitHub-enabled workers, so
  // analysis-only workers never acknowledge (drop) delivery jobs.
  const schedulerWorker = new Worker(
    SCHEDULER_QUEUE,
    async (job) => {
      if (job.name === "retention") {
        // Retention cleanup (A12): single PostgreSQL authority,
        // batched deletes; dry-run via CHANGEIMPACT_RETENTION_DRY_RUN=1.
        const report = await store.runRetention({
          dryRun: process.env["CHANGEIMPACT_RETENTION_DRY_RUN"] === "1",
        });
        audit({ event: "retention.completed", ...report });
        return;
      }
      if (job.name === "scanner") {
        const nowIso = new Date().toISOString();
        for (const expired of await store.listExpiredRuns(20)) {
          await store.requeueExpiredRun(
            expired.workspaceId,
            expired.runId,
            nowIso,
          );
        }
        for (const deliveryId of await store.listExpiredDeliveries(20)) {
          await store.requeueExpiredDelivery(deliveryId, nowIso);
        }
        // Queued-run backstop (M4 review): runs whose outbox job was
        // lost before execution are re-enqueued from DB truth;
        // claimRun CAS makes duplicates harmless.
        const staleQueued = await store.listStaleQueuedRuns(
          new Date(Date.now() - 60_000).toISOString(),
          20,
        );
        for (const stale of staleQueued) {
          await analysisQueue.add(
            "analysis",
            {
              kind: "analysis",
              runId: stale.runId,
              workspaceId: stale.workspaceId,
            },
            {
              jobId: `${stale.runId}-${randomUUID()}`,
              removeOnComplete: { count: 100 },
              removeOnFail: { count: 1000 },
            },
          );
        }
        if (githubDispatcher !== undefined) {
          await githubDispatcher.scanOnce({
            enqueueDelivery: async (deliveryId) => {
              await githubQueue.add(
                "github-delivery",
                { kind: "delivery", deliveryId },
                {
                  jobId: `${deliveryId}-${randomUUID()}`,
                  removeOnComplete: { count: 100 },
                  removeOnFail: { count: 1000 },
                },
              );
            },
            enqueuePublish: async (deliveryId) => {
              await githubQueue.add(
                "github-publish",
                { kind: "publish", deliveryId },
                {
                  jobId: `publish-${deliveryId}-${randomUUID()}`,
                  removeOnComplete: { count: 100 },
                  removeOnFail: { count: 1000 },
                },
              );
            },
          });
        }
        return;
      }
      // Unknown scheduler job: nothing to do.
    },
    {
      connection: schedulerConnection,
      concurrency: 1,
      lockDuration: 120_000,
    },
  );
  // GitHub queue consumer exists ONLY when GitHub is configured.
  let githubWorker: Worker | undefined;
  if (githubDispatcher !== undefined) {
    const dispatcher = githubDispatcher;
    githubWorker = new Worker(
      GITHUB_QUEUE,
      async (job) => {
        const data = job.data as { deliveryId?: string };
        if (typeof data.deliveryId !== "string") return;
        if ((job.data as { kind?: string }).kind === "publish") {
          const record = await store.getGitHubDelivery(data.deliveryId);
          if (record !== null) {
            await dispatcher.publishById(record, workerId);
          }
          return;
        }
        await dispatcher.processDeliveryById(data.deliveryId, workerId);
      },
      {
        connection: githubConnection,
        concurrency: githubConcurrency,
        lockDuration: 120_000,
      },
    );
  }
  const allWorkers = [
    analysisWorker,
    schedulerWorker,
    ...(githubWorker !== undefined ? [githubWorker] : []),
  ];
  for (const worker of allWorkers) {
    worker.on("completed", (job) => {
      metrics.jobs.inc({
        queue: job?.queueName ?? "unknown",
        outcome: "completed",
      });
    });
    worker.on("failed", (job, error) => {
      metrics.jobs.inc({
        queue: job?.queueName ?? "unknown",
        outcome: "failed",
      });
      metrics.errors.inc({ category: "job_failed" });
      audit({
        event: "worker.job_failed",
        queue: job?.queueName ?? "unknown",
        jobId: job?.id ?? null,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
    worker.on("error", (error) => {
      audit({
        event: "worker.error",
        errorName: error instanceof Error ? error.name : "unknown",
      });
    });
  }

  const server = createServer((request, response) => {
    void (async (): Promise<void> => {
      const url = request.url ?? "";
      if (url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url === "/metrics") {
        if (
          !metricsAuthorized(
            request.headers.authorization,
            config.metricsToken,
          )
        ) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "unauthorized" }));
          return;
        }
        response.writeHead(200, { "content-type": metrics.contentType });
        response.end(await metrics.render());
        return;
      }
      if (url === "/readyz") {
        try {
          await store.validateReady();
          await analysisConnection.ping();
          await fs.stat(config.dataDir);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "ready" }));
        } catch {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "not_ready" }));
        }
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "not_found" }));
    })();
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await relay.stop().catch(() => undefined);
    await analysisWorker.close().catch(() => undefined);
    await schedulerWorker.close().catch(() => undefined);
    await githubWorker?.close().catch(() => undefined);
    await githubQueue.close().catch(() => undefined);
    await analysisQueue.close().catch(() => undefined);
    await schedulerQueue.close().catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    }).catch(() => undefined);
    await analysisConnection.quit().catch(() => undefined);
    await githubConnection.quit().catch(() => undefined);
    await schedulerConnection.quit().catch(() => undefined);
    await queueConnection.quit().catch(() => undefined);
    await store.close().catch(() => undefined);
  };

  try {
    relay.start();
    // Registered unconditionally on the SCHEDULER queue (P8-6
    // review): the scanner handler also owns the expired-lease sweep
    // and the stale-queued-run backstop, which analysis-only workers
    // still need; only the GitHub scanOnce call inside is gated.
    // BullMQ v6 job schedulers replace the v5 repeat option.
    await schedulerQueue.upsertJobScheduler(
      "scanner",
      { every: 60_000 },
      {
        name: "scanner",
        data: {},
        opts: {
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 1000 },
        },
      },
    );
    // Daily retention cleanup (R-F/A12): single PG retention
    // authority; dry-run switchable via env.
    await schedulerQueue.upsertJobScheduler(
      "retention",
      { every: 24 * 60 * 60 * 1000 },
      {
        name: "retention",
        data: {},
        opts: {
          removeOnComplete: { count: 10 },
          removeOnFail: { count: 20 },
        },
      },
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(workerPort, workerHost, () => resolve());
    });
  } catch (error) {
    await shutdown().catch(() => undefined);
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.stdout.write(
    `${JSON.stringify({ event: "worker.listening", workerId, host: workerHost, port: workerPort, analysisConcurrency, githubConcurrency })}\n`,
  );
  return 0;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 2;
    });
}
