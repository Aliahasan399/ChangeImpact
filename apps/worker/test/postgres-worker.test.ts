import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ANALYSIS_QUEUE,
  OutboxRelay,
  PostgresServerStore,
  createRedisConnection,
} from "@changeimpact/postgres-store";
import { Queue, Worker } from "bullmq";
import { afterAll, describe, expect, it } from "vitest";
import {
  AnalysisService,
  buildApp,
  loadApiConfig,
} from "@changeimpact/api";

/**
 * API + outbox relay + BullMQ worker over real PostgreSQL/Redis
 * (P8-3): a run submitted through the HTTP API is executed by the
 * worker-side claim path to completion. Skipped without both test
 * URLs.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ??
  process.env["DATABASE_URL"];
const REDIS_URL =
  process.env["CHANGEIMPACT_TEST_REDIS_URL"] ?? process.env["REDIS_URL"];
const describeAll =
  DATABASE_URL !== undefined && REDIS_URL !== undefined
    ? describe
    : describe.skip;

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

describeAll("PostgreSQL API + relay + worker execution", () => {
  let dir: string;
  let store: PostgresServerStore;
  let relay: OutboxRelay;
  let queue: Queue;
  let worker: Worker;

  afterAll(async () => {
    await worker?.close().catch(() => undefined);
    await relay?.stop().catch(() => undefined);
    await queue?.close().catch(() => undefined);
    await store?.close();
    if (dir !== undefined) {
      await fs.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  });

  it("executes a submitted run in the worker to completion", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-pg-worker-"));
    const repoDir = path.join(dir, "repo");
    await fs.mkdir(repoDir, { recursive: true });
    git(repoDir, ["init", "-q"]);
    git(repoDir, ["config", "user.email", "test@example.invalid"]);
    git(repoDir, ["config", "user.name", "Worker Test"]);
    await fs.writeFile(path.join(repoDir, "a.txt"), "one\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "one"]);
    const base = git(repoDir, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(repoDir, "a.txt"), "two\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "two"]);
    const head = git(repoDir, ["rev-parse", "HEAD"]);

    store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    const meta = await store.init();
    const token = await store.createToken({
      workspaceId: meta.workspaceId,
      scopes: ["repo:read", "analysis:run", "report:read"],
      label: "pg-worker-test",
      expiresAt: null,
    });
    const registered = await store.registerRepository({
      workspaceId: meta.workspaceId,
      canonicalPath: path.resolve(repoDir),
      canonicalKey: `pg-worker-${randomUUID()}`,
      gitRepositoryId: "b".repeat(64),
      displayName: "repo",
    });

    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: dir,
      CHANGEIMPACT_STORAGE: "postgres",
      DATABASE_URL: DATABASE_URL as string,
      CHANGEIMPACT_REDIS_URL: REDIS_URL as string,
    });
    const app = buildApp({ store, config });

    queue = new Queue(ANALYSIS_QUEUE, {
      connection: createRedisConnection(REDIS_URL as string),
    });
    relay = new OutboxRelay(
      store,
      createRedisConnection(REDIS_URL as string),
    );
    const workerService = new AnalysisService(
      store,
      2,
      () => undefined,
      { queueMode: true },
    );
    worker = new Worker(
      ANALYSIS_QUEUE,
      async (job) => {
        const data = job.data as {
          runId?: string;
          workspaceId?: string;
        };
        if (
          typeof data.runId !== "string" ||
          typeof data.workspaceId !== "string"
        ) {
          return;
        }
        await workerService.executeClaimedRun(
          data.workspaceId,
          data.runId,
          "worker-test",
        );
      },
      {
        connection: createRedisConnection(REDIS_URL as string),
        concurrency: 2,
      },
    );
    relay.start();

    try {
      await app.ready();
      const submitted = await app.inject({
        method: "POST",
        url: "/v1/analyses",
        headers: {
          authorization: `Bearer ${token.rawToken}`,
          "idempotency-key": `pg-worker-${randomUUID()}`,
        },
        payload: {
          repositoryId: registered.record.id,
          base,
          head,
          comparison: "merge-base",
        },
      });
      expect(submitted.statusCode).toBe(202);
      const runId = submitted.json().id as string;
      expect(typeof runId).toBe("string");

      const deadline = Date.now() + 90_000;
      let status = "";
      while (Date.now() < deadline) {
        const res = await app.inject({
          method: "GET",
          url: `/v1/analyses/${runId}`,
          headers: { authorization: `Bearer ${token.rawToken}` },
        });
        expect(res.statusCode).toBe(200);
        status = res.json().status as string;
        if (status === "completed" || status === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(status).toBe("completed");

      const detail = await app.inject({
        method: "GET",
        url: `/v1/analyses/${runId}`,
        headers: { authorization: `Bearer ${token.rawToken}` },
      });
      expect(detail.json().summary).toBeDefined();
    } finally {
      await app.close();
    }
  }, 180_000);
});
