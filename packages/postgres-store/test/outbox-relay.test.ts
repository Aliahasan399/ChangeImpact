import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ANALYSIS_QUEUE,
  OutboxRelay,
  PostgresServerStore,
  createRedisConnection,
} from "../src/index.js";

/**
 * Outbox relay integration (P8-3 chunk 1): rows written
 * transactionally by the store are published to BullMQ exactly
 * once-marked, with ids-only payloads. Skipped without both a
 * PostgreSQL and a Redis test URL.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const REDIS_URL =
  process.env["CHANGEIMPACT_TEST_REDIS_URL"] ?? process.env["REDIS_URL"];
const describeAll =
  DATABASE_URL !== undefined && REDIS_URL !== undefined
    ? describe
    : describe.skip;

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describeAll("OutboxRelay over real Redis", () => {
  let dir: string;
  let store: PostgresServerStore;
  let workspaceId: string;
  let repositoryId: string;
  let relay: OutboxRelay;
  let queue: Queue;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-relay-"));
    store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    workspaceId = (await store.init()).workspaceId;
    const repo = await store.registerRepository({
      workspaceId,
      canonicalPath: "/repos/relay-demo",
      canonicalKey: `relay-demo-${randomUUID()}`,
      gitRepositoryId: sha("relay-git"),
      displayName: "relay-demo",
    });
    repositoryId = repo.record.id;
    relay = new OutboxRelay(store, createRedisConnection(REDIS_URL as string));
    queue = new Queue(ANALYSIS_QUEUE, {
      connection: createRedisConnection(REDIS_URL as string),
    });
  }, 60_000);

  afterAll(async () => {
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

  it("publishes a transactional outbox row once with an ids-only payload", async () => {
    const created = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("relay-git"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha(`relay-req-${randomUUID()}`),
      idempotencyKeyHash: sha(`relay-idem-${randomUUID()}`),
    });
    expect(created.created).toBe(true);
    const runId = created.record.id;

    const before = await store.fetchUnpublishedOutbox(500);
    const row = before.find((r) => r.aggregateId === runId);
    expect(row).toBeDefined();

    const published = await relay.relayOnce();
    expect(published).toBeGreaterThanOrEqual(1);

    const job = await queue.getJob(`${runId}-${row?.id}`);
    expect(job).toBeDefined();
    expect(job?.name).toBe("analysis");
    expect(job?.data).toEqual({
      kind: "analysis",
      runId,
      workspaceId,
    });

    const after = await store.fetchUnpublishedOutbox(500);
    expect(after.some((r) => r.id === row?.id)).toBe(false);
    // A second pass must not re-publish our row (other suites sharing
    // this database may legitimately add their own rows meanwhile).
    await relay.relayOnce();
    const afterSecond = await store.fetchUnpublishedOutbox(500);
    expect(afterSecond.some((r) => r.id === row?.id)).toBe(false);
  }, 120_000);
});
