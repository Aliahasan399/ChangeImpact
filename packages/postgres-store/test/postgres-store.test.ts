import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveScanConfig } from "@changeimpact/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresServerStore } from "../src/index.js";

/**
 * Disposable-PostgreSQL integration suite (ADR-035 P8-1). Skipped
 * unless CHANGEIMPACT_TEST_DATABASE_URL (or DATABASE_URL) points at a
 * migrated database; CI runs `prisma migrate deploy` first.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const describePg = DATABASE_URL ? describe : describe.skip;

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describePg("PostgresServerStore (disposable PostgreSQL)", () => {
  let dir: string;
  let store: PostgresServerStore;
  let workspaceId: string;
  let repositoryId: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-pg-store-"));
    store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    workspaceId = (await store.init()).workspaceId;
    const registered = await store.registerRepository({
      workspaceId,
      canonicalPath: "/repos/pg-demo",
      canonicalKey: `pg-demo-${randomUUID()}`,
      gitRepositoryId: sha("pg-git-repo"),
      displayName: "pg-demo",
    });
    repositoryId = registered.record.id;
  }, 60_000);

  afterAll(async () => {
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

  async function createRun(
    tag: string,
    repoId: string = repositoryId,
  ) {
    const created = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repoId,
      gitRepositoryId: sha("pg-git-repo"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha(`pg-req-${tag}-${randomUUID()}`),
      idempotencyKeyHash: sha(`pg-idem-${tag}-${randomUUID()}`),
      effectiveScanConfig: resolveScanConfig({}),
    });
    return created.record;
  }

  it("init is stable and validateReady passes on a migrated schema", async () => {
    const again = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    try {
      expect((await again.init()).workspaceId).toBe(workspaceId);
      expect(await again.cursorKey()).toMatch(/^[a-f0-9]{64}$/u);
      await again.validateReady();
    } finally {
      await again.close();
    }
  });

  it("creates, verifies, lists, and revokes tokens", async () => {
    const created = await store.createToken({
      workspaceId,
      scopes: ["repo:read", "analysis:run"],
      label: "pg-test",
      expiresAt: null,
    });
    const principal = await store.verifyToken(created.rawToken);
    expect(principal?.tokenId).toBe(created.record.tokenId);
    expect(principal?.workspaceId).toBe(workspaceId);
    expect(principal?.scopes).toEqual(["repo:read", "analysis:run"]);
    expect(await store.verifyToken(`${created.rawToken}x`)).toBeNull();
    const listed = await store.listTokens(workspaceId);
    expect(
      listed.some((record) => record.tokenId === created.record.tokenId),
    ).toBe(true);
    expect(await store.revokeToken(workspaceId, created.record.tokenId)).toBe(
      true,
    );
    expect(await store.verifyToken(created.rawToken)).toBeNull();
    expect(await store.revokeToken(workspaceId, created.record.tokenId)).toBe(
      false,
    );
  });

  it("deduplicates repositories and isolates workspaces", async () => {
    const again = await store.registerRepository({
      workspaceId,
      canonicalPath: "/repos/pg-demo",
      canonicalKey: (await store.getRepository(workspaceId, repositoryId))
        ?.canonicalKey as string,
      gitRepositoryId: sha("pg-git-repo"),
      displayName: "pg-demo",
    });
    expect(again.created).toBe(false);
    expect(again.record.id).toBe(repositoryId);
    expect(await store.getRepository(randomUUID(), repositoryId)).toBeNull();
    expect(await store.listRepositories(randomUUID())).toEqual([]);
  });

  it("claims runs idempotently and replays without duplication", async () => {
    const requestHash = sha(`pg-replay-req-${randomUUID()}`);
    const idempotencyKeyHash = sha(`pg-replay-idem-${randomUUID()}`);
    const input = {
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("pg-git-repo"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base" as const,
      includeUntracked: false,
      requestHash,
      idempotencyKeyHash,
      effectiveScanConfig: resolveScanConfig({}),
    };
    const first = await store.createRunIdempotent(input);
    expect(first.created).toBe(true);
    expect(first.record.effectiveScanConfig).toEqual(
      resolveScanConfig({}),
    );
    const replay = await store.createRunIdempotent(input);
    expect(replay.created).toBe(false);
    expect(replay.record.id).toBe(first.record.id);
    await expect(
      store.createRunIdempotent({
        ...input,
        requestHash: sha("pg-replay-other"),
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("enforces transitions and isolates runs by workspace", async () => {
    const run = await createRun("transition");
    await expect(
      store.transitionRun(workspaceId, run.id, "completed"),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const claimed = await store.claimRun(
      workspaceId,
      run.id,
      "worker-pg",
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect(claimed?.status).toBe("running");
    const completed = await store.transitionRun(
      workspaceId,
      run.id,
      "completed",
      {
        completedAt: new Date().toISOString(),
        analysisId: sha("pg-analysis"),
        partial: false,
        summary: {
          findingCount: 1,
          evidenceCount: 2,
          gapCount: 0,
          recommendationCount: 0,
          testGapCount: 0,
          riskAssessmentCount: 1,
        },
      },
    );
    expect(completed.status).toBe("completed");
    expect(completed.summary?.findingCount).toBe(1);
    expect(await store.getRun(randomUUID(), run.id)).toBeNull();
    expect(await store.getRun(workspaceId, "not-a-uuid")).toBeNull();
  });

  it("fences claims and dead-letters after the attempt cap", async () => {
    const run = await createRun("claims");
    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = await store.claimRun(
      workspaceId,
      run.id,
      "worker-pg",
      lease,
    );
    expect(claimed?.fenceToken).toBe(1);
    expect(claimed?.attempts).toBe(1);
    expect(
      await store.claimRun(workspaceId, run.id, "worker-other", lease),
    ).toBeNull();
    expect(
      await store.heartbeatRun(workspaceId, run.id, "worker-pg", 42, lease),
    ).toBe(false);
    expect(
      await store.heartbeatRun(workspaceId, run.id, "worker-pg", 1, lease),
    ).toBe(true);
    expect(
      await store.requeueExpiredRun(
        workspaceId,
        run.id,
        new Date().toISOString(),
      ),
    ).toBeNull();
    for (const attempt of [1, 2, 3]) {
      const result = await store.requeueExpiredRun(
        workspaceId,
        run.id,
        new Date(Date.now() + 120_000).toISOString(),
      );
      if (attempt < 3) {
        expect(result?.status).toBe("queued");
        const again = await store.claimRun(
          workspaceId,
          run.id,
          "worker-pg",
          new Date(Date.now() - 1000).toISOString(),
        );
        expect(again?.status).toBe("running");
      } else {
        expect(result?.status).toBe("failed");
        expect(result?.errorCode).toBe("dead-letter");
        expect(result?.deadLetterAt).not.toBeNull();
      }
    }
  });

  it("appends sequenced events and trims retention to 500", async () => {
    const run = await createRun("events");
    const first = await store.appendEvent(workspaceId, run.id, {
      type: "stage",
      stage: "one",
    });
    const second = await store.appendEvent(workspaceId, run.id, {
      type: "stage",
      stage: "two",
    });
    expect([first.seq, second.seq]).toEqual([1, 2]);
    expect(
      (await store.listRunEvents(workspaceId, run.id, 1)).map((e) => e.seq),
    ).toEqual([2]);
    expect(await store.listRunEvents(randomUUID(), run.id, 0)).toEqual([]);

    const busy = await createRun("events-busy");
    for (let i = 0; i < 505; i += 1) {
      await store.appendEvent(workspaceId, busy.id, {
        type: "progress",
        code: `step-${i}`,
      });
    }
    const retained = await store.listRunEvents(workspaceId, busy.id, 0);
    expect(retained).toHaveLength(500);
    const record = await store.getRun(workspaceId, busy.id);
    const lastSeq = retained[retained.length - 1]?.seq;
    // Retention contract (count-based): exactly the newest 500
    // events, strictly increasing seqs, nextEventSeq past the last.
    // Absolute seq values may skip under tx retries in parallel
    // suites, so first-seq is bounded below rather than exact.
    expect(lastSeq).toBeGreaterThanOrEqual(505);
    expect(record?.nextEventSeq).toBe((lastSeq ?? 0) + 1);
    expect(retained[0]?.seq).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < retained.length; i += 1) {
      expect(retained[i]?.seq).toBeGreaterThan(
        retained[i - 1]?.seq as number,
      );
    }
  }, 180_000);

  it("paginates runs with keyset cursors and filters", async () => {
    const registered = await store.registerRepository({
      workspaceId,
      canonicalPath: "/repos/pg-page",
      canonicalKey: `pg-page-${randomUUID()}`,
      gitRepositoryId: sha("pg-page-git"),
      displayName: "pg-page",
    });
    const runs = [
      await createRun("page-a", registered.record.id),
      await createRun("page-b", registered.record.id),
      await createRun("page-c", registered.record.id),
    ];
    const expected = [...runs].sort((x, y) =>
      x.createdAt === y.createdAt
        ? y.id.localeCompare(x.id)
        : y.createdAt.localeCompare(x.createdAt),
    );
    const page1 = await store.listRunsPage(workspaceId, {
      limit: 2,
      repositoryId: registered.record.id,
    });
    expect(page1.runs.map((r) => r.id)).toEqual(
      expected.slice(0, 2).map((r) => r.id),
    );
    expect(page1.corruptRunCount).toBe(0);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await store.listRunsPage(workspaceId, {
      limit: 2,
      repositoryId: registered.record.id,
      cursor: page1.nextCursor,
    });
    expect(page2.runs.map((r) => r.id)).toEqual(
      expected.slice(2).map((r) => r.id),
    );
    expect(page2.nextCursor).toBeNull();

    // Deterministic tie-break (A16): identical createdAt rows order
    // by runId desc.
    const pool = new pg.Pool({
      connectionString: DATABASE_URL as string,
    });
    try {
      await pool.query(
        'UPDATE analysis_runs SET "createdAt" = $1 WHERE id = ANY($2)',
        [new Date("2026-01-01T00:00:00.000Z"), runs.map((r) => r.id)],
      );
    } finally {
      await pool.end();
    }
    const tied = await store.listRunsPage(workspaceId, {
      limit: 10,
      repositoryId: registered.record.id,
    });
    expect(tied.runs.map((r) => r.id)).toEqual(
      runs.map((r) => r.id).sort().reverse(),
    );

    const completed = await store.listRunsPage(workspaceId, {
      limit: 10,
      repositoryId: registered.record.id,
      status: "completed",
    });
    expect(completed.runs).toEqual([]);
    expect(
      (await store.listRunsPage(randomUUID(), { limit: 10 })).runs,
    ).toEqual([]);
  });

  it("round-trips report artifacts through the artifact store", async () => {
    const run = await createRun("reports");
    expect(await store.loadReportText(run.id, "impact")).toBeNull();
    await store.saveReports(run.id, "{\"impact\":true}", "{\"change\":true}");
    expect(await store.loadReportText(run.id, "impact")).toBe(
      "{\"impact\":true}",
    );
    expect(await store.loadReportText(run.id, "change")).toBe(
      "{\"change\":true}",
    );
    const file = await fs.readFile(
      path.join(dir, "reports", run.id, "impact.json"),
      "utf8",
    );
    expect(file).toBe("{\"impact\":true}");

    // Tampered bytes fail SHA-256 verification against ArtifactRecord.
    await fs.writeFile(
      path.join(dir, "reports", run.id, "impact.json"),
      "{\"tampered\":true}",
      "utf8",
    );
    await expect(store.loadReportText(run.id, "impact")).rejects.toMatchObject(
      { code: "STORE_CORRUPT" },
    );
  });

  it("boot recovery is a no-op for queued/running work (ADR-035 A3)", async () => {
    const run = await createRun("recovery");
    await store.claimRun(
      workspaceId,
      run.id,
      "worker-pg",
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect(await store.recoverInterruptedRuns(workspaceId)).toEqual({
      recovered: 0,
      corrupt: 0,
    });
    expect(await store.recoverGitHubDeliveries()).toEqual({
      recovered: 0,
      pruned: 0,
      exhausted: 0,
    });
    const after = await store.getRun(workspaceId, run.id);
    expect(after?.status).toBe("running");
  });

  it("deduplicates, claims, and requeues GitHub deliveries", async () => {
    const deliveryId = randomUUID();
    // Per-run unique repository id so residue from earlier local runs
    // against a reused database cannot skew the supersede count.
    const repoId = 9000 + Math.floor(Math.random() * 1_000_000);
    const input = {
      deliveryId,
      workspaceId,
      installationId: 42,
      repositoryId: repoId,
      pullNumber: 7,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: repoId,
      headRepositoryId: null,
    };
    const recorded = await store.recordGitHubDelivery(input);
    expect(recorded.deduplicated).toBe(false);
    expect(recorded.record.state).toBe("queued");
    const duplicate = await store.recordGitHubDelivery(input);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.record.deliveryId).toBe(deliveryId);

    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = await store.claimDelivery(
      deliveryId,
      "worker-pg",
      lease,
    );
    expect(claimed?.state).toBe("processing");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.fenceToken).toBe(1);
    expect(
      await store.claimDelivery(deliveryId, "worker-other", lease),
    ).toBeNull();
    expect(
      await store.heartbeatDelivery(deliveryId, "worker-pg", 9, lease),
    ).toBe(false);
    expect(
      await store.heartbeatDelivery(deliveryId, "worker-pg", 1, lease),
    ).toBe(true);
    const requeued = await store.requeueExpiredDelivery(
      deliveryId,
      new Date(Date.now() + 120_000).toISOString(),
    );
    expect(requeued?.state).toBe("queued");
    expect(requeued?.fenceToken).toBe(2);

    // Fail the delivery, then redelivery requeues it (ADR-034 A7).
    await store.claimDelivery(deliveryId, "worker-pg", lease);
    await store.updateGitHubDelivery(deliveryId, {
      state: "failed",
      lastErrorCode: "github_network",
    });
    const redelivered = await store.recordGitHubDelivery(input);
    expect(redelivered.requeued).toBe(true);
    expect(redelivered.record.state).toBe("queued");

    // effectiveConfig patch round-trips through the JSON column.
    const withConfig = await store.updateGitHubDelivery(deliveryId, {
      effectiveConfig: {
        failOn: "high",
        prCommentMaxFindings: 10,
        scanConfig: resolveScanConfig({}),
        policyVersion: "github-policy/1",
      },
    });
    expect(withConfig?.effectiveConfig?.failOn).toBe("high");
    expect(
      (await store.getGitHubDelivery(deliveryId))?.effectiveConfig
        ?.prCommentMaxFindings,
    ).toBe(10);

    // listUnpublished: outcome-bearing completions surface;
    // null-outcome completions never shadow them.
    const pubId = randomUUID();
    await store.recordGitHubDelivery({
      ...input,
      deliveryId: pubId,
      repositoryId: 9101,
      pullNumber: 3,
    });
    await store.claimDelivery(pubId, "worker-pg", lease);
    await store.updateGitHubDelivery(pubId, {
      state: "completed",
      outcome: { kind: "completed", reason: null, conclusion: "success" },
    });
    const silentId = randomUUID();
    await store.recordGitHubDelivery({
      ...input,
      deliveryId: silentId,
      repositoryId: 9101,
      pullNumber: 4,
    });
    await store.claimDelivery(silentId, "worker-pg", lease);
    await store.updateGitHubDelivery(silentId, { state: "completed" });
    const unpublished = await store.listUnpublishedGitHubDeliveries(50);
    expect(unpublished.some((r) => r.deliveryId === pubId)).toBe(true);
    expect(unpublished.some((r) => r.deliveryId === silentId)).toBe(false);

    // Regression (confirmation LOW): >limit explicitly-nulled-outcome
    // completions received BEFORE an eligible completion must not
    // starve it out of a small-limit listing. Clear unpublished
    // residue first so the assertion is deterministic on reused DBs.
    const cleanupPool = new pg.Pool({
      connectionString: DATABASE_URL as string,
    });
    try {
      await cleanupPool.query(
        `DELETE FROM github_deliveries
         WHERE state IN ('completed','failed') AND "publishedAt" IS NULL`,
      );
    } finally {
      await cleanupPool.end();
    }
    for (let i = 0; i < 3; i += 1) {
      const nulledId = randomUUID();
      await store.recordGitHubDelivery({
        ...input,
        deliveryId: nulledId,
        repositoryId: 9102,
        pullNumber: 10 + i,
      });
      await store.claimDelivery(nulledId, "worker-pg", lease);
      await store.updateGitHubDelivery(nulledId, {
        state: "completed",
        outcome: { kind: "completed", reason: null, conclusion: "success" },
      });
      await store.updateGitHubDelivery(nulledId, { outcome: null });
    }
    const lateId = randomUUID();
    await store.recordGitHubDelivery({
      ...input,
      deliveryId: lateId,
      repositoryId: 9102,
      pullNumber: 99,
    });
    await store.claimDelivery(lateId, "worker-pg", lease);
    await store.updateGitHubDelivery(lateId, {
      state: "completed",
      outcome: { kind: "completed", reason: null, conclusion: "success" },
    });
    const small = await store.listUnpublishedGitHubDeliveries(2);
    expect(small.some((r) => r.deliveryId === lateId)).toBe(true);

    expect(await store.getGitHubDelivery(deliveryId, randomUUID())).toBeNull();
    const superseded = await store.supersedeOpenDeliveriesForPull(
      workspaceId,
      repoId,
      7,
    );
    expect(superseded).toBe(1);
    await expect(
      store.updateGitHubDelivery(deliveryId, { state: "queued" }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("manages GitHub bindings", async () => {
    const binding = await store.putGitHubBinding({
      workspaceId,
      githubRepositoryId: 9001,
      apiRepositoryId: repositoryId,
    });
    expect(binding.apiRepositoryId).toBe(repositoryId);
    expect(
      (await store.getGitHubBinding(workspaceId, 9001))?.apiRepositoryId,
    ).toBe(repositoryId);
    expect(
      (await store.listGitHubBindings(workspaceId)).some(
        (b) => b.githubRepositoryId === 9001,
      ),
    ).toBe(true);
    expect(await store.deleteGitHubBinding(workspaceId, 9001)).toBe(true);
    expect(await store.getGitHubBinding(workspaceId, 9001)).toBeNull();
    expect(await store.deleteGitHubBinding(workspaceId, 9001)).toBe(false);
  });

  it("concurrent duplicates, claims, and appends resolve exactly once", async () => {
    const input = {
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("pg-git-repo"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base" as const,
      includeUntracked: false,
      requestHash: sha(`pg-conc-req-${randomUUID()}`),
      idempotencyKeyHash: sha(`pg-conc-idem-${randomUUID()}`),
    };
    const [r1, r2] = await Promise.all([
      store.createRunIdempotent(input),
      store.createRunIdempotent(input),
    ]);
    expect(r1.record.id).toBe(r2.record.id);
    expect([r1.created, r2.created].sort()).toEqual([false, true]);

    const delivery = {
      deliveryId: randomUUID(),
      workspaceId,
      installationId: 42,
      repositoryId: 9200,
      pullNumber: 1,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: 9200,
      headRepositoryId: null,
    };
    const [d1, d2] = await Promise.all([
      store.recordGitHubDelivery(delivery),
      store.recordGitHubDelivery(delivery),
    ]);
    expect(d1.record.deliveryId).toBe(d2.record.deliveryId);
    expect([d1.deduplicated, d2.deduplicated].sort()).toEqual([
      false,
      true,
    ]);

    const claimable = await createRun("conc-claim");
    const lease = new Date(Date.now() + 60_000).toISOString();
    const [c1, c2] = await Promise.all([
      store.claimRun(workspaceId, claimable.id, "worker-a", lease),
      store.claimRun(workspaceId, claimable.id, "worker-b", lease),
    ]);
    expect([c1 !== null, c2 !== null].filter(Boolean)).toHaveLength(1);

    const evRun = await createRun("conc-events");
    const events = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.appendEvent(workspaceId, evRun.id, {
          type: "progress",
          code: `c${i}`,
        }),
      ),
    );
    expect(new Set(events.map((e) => e.seq))).toEqual(
      new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
  });

  it("transitionRun CAS: exactly one concurrent transition wins", async () => {
    const run = await createRun("transition-cas");
    const results = await Promise.allSettled([
      store.transitionRun(workspaceId, run.id, "running", {
        startedAt: new Date().toISOString(),
      }),
      store.transitionRun(workspaceId, run.id, "cancelled", {
        completedAt: new Date().toISOString(),
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      (rejected[0] as PromiseRejectedResult).reason,
    ).toMatchObject({ code: "STORE_CONFLICT" });
    const winner = fulfilled[0] as PromiseFulfilledResult<
      Awaited<ReturnType<typeof store.getRun>>
    >;
    const final = await store.getRun(workspaceId, run.id);
    expect(final?.status).toBe(
      (winner.value as { status: string }).status,
    );
  });

  it("writes outbox rows transactionally on run creation (not on replay)", async () => {
    const input = {
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("pg-git-repo"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base" as const,
      includeUntracked: false,
      requestHash: sha(`pg-outbox-req-${randomUUID()}`),
      idempotencyKeyHash: sha(`pg-outbox-idem-${randomUUID()}`),
    };
    const first = await store.createRunIdempotent(input);
    expect(first.created).toBe(true);
    const replay = await store.createRunIdempotent(input);
    expect(replay.created).toBe(false);

    const pool = new pg.Pool({
      connectionString: DATABASE_URL as string,
    });
    try {
      const res = await pool.query(
        'SELECT "jobKind", payload, "publishedAt" FROM outbox_events WHERE "aggregateId" = $1',
        [first.record.id],
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]?.jobKind).toBe("analysis");
      expect(res.rows[0]?.payload).toMatchObject({
        runId: first.record.id,
      });
      expect(res.rows[0]?.publishedAt).toBeNull();
    } finally {
      await pool.end();
    }

    const unpublished = await store.fetchUnpublishedOutbox(500);
    const row = unpublished.find(
      (r) => r.aggregateId === first.record.id,
    );
    expect(row).toBeDefined();
    expect(await store.markOutboxPublished(row?.id as string)).toBe(true);
    expect(await store.markOutboxPublished(row?.id as string)).toBe(false);
  });

  it("writes outbox rows on delivery creation and redelivery-requeue", async () => {
    const deliveryId = randomUUID();
    const input = {
      deliveryId,
      workspaceId,
      installationId: 42,
      repositoryId: 9300,
      pullNumber: 1,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: 9300,
      headRepositoryId: null,
    };
    await store.recordGitHubDelivery(input);
    const pool = new pg.Pool({
      connectionString: DATABASE_URL as string,
    });
    try {
      const countFor = async (): Promise<number> => {
        const res = await pool.query(
          'SELECT COUNT(*)::int AS n FROM outbox_events WHERE "aggregateId" = $1',
          [deliveryId],
        );
        return res.rows[0]?.n as number;
      };
      expect(await countFor()).toBe(1);

      // Duplicate acceptance does not add another row.
      await store.recordGitHubDelivery(input);
      expect(await countFor()).toBe(1);

      // Fail retryably, then redelivery requeues with a fresh row
      // once the previous row is published.
      const lease = new Date(Date.now() + 60_000).toISOString();
      await store.claimDelivery(deliveryId, "worker-pg", lease);
      await store.updateGitHubDelivery(deliveryId, {
        state: "failed",
        lastErrorCode: "github_network",
      });
      const unpublished = await store.fetchUnpublishedOutbox(500);
      const firstRow = unpublished.find(
        (r) => r.aggregateId === deliveryId,
      );
      expect(firstRow).toBeDefined();
      await store.markOutboxPublished(firstRow?.id as string);

      const redelivered = await store.recordGitHubDelivery(input);
      expect(redelivered.requeued).toBe(true);
      expect(await countFor()).toBe(2);
    } finally {
      await pool.end();
    }
  });

  it("claimPublication fences by lease and fenceToken", async () => {
    const key = {
      workspaceId,
      // Per-run unique so reused databases start at fence 1.
      repositoryId: 4000 + Math.floor(Math.random() * 1_000_000),
      pullNumber: 9,
    };
    const lease = (): string =>
      new Date(Date.now() + 60_000).toISOString();
    const fence1 = await store.claimPublication({
      ...key,
      claimedBy: "worker-a",
      leaseExpiresAt: lease(),
    });
    expect(fence1).toBe(1);
    expect(
      await store.claimPublication({
        ...key,
        claimedBy: "worker-b",
        leaseExpiresAt: lease(),
      }),
    ).toBeNull();
    expect(
      await store.releasePublication({
        ...key,
        claimedBy: "worker-b",
        fenceToken: fence1 as number,
      }),
    ).toBe(false);
    expect(
      await store.releasePublication({
        ...key,
        claimedBy: "worker-a",
        fenceToken: fence1 as number,
      }),
    ).toBe(true);
    expect(
      await store.claimPublication({
        ...key,
        claimedBy: "worker-b",
        leaseExpiresAt: lease(),
      }),
    ).toBe(2);
  });

  it("enforces lease fences on append/save/transition writes", async () => {
    const run = await createRun("fence-writes");
    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = await store.claimRun(
      workspaceId,
      run.id,
      "worker-fence",
      lease,
    );
    const fence = {
      claimedBy: "worker-fence",
      fenceToken: claimed?.fenceToken ?? 0,
    };
    await expect(
      store.appendEvent(
        workspaceId,
        run.id,
        { type: "stage", stage: "x" },
        { claimedBy: "worker-fence", fenceToken: fence.fenceToken + 9 },
      ),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const okEvent = await store.appendEvent(
      workspaceId,
      run.id,
      { type: "stage", stage: "x" },
      fence,
    );
    expect(okEvent.seq).toBeGreaterThan(0);
    const sysEvent = await store.appendEvent(
      workspaceId,
      run.id,
      { type: "error", code: "events-expired" },
      "system",
    );
    expect(sysEvent.seq).toBeGreaterThan(okEvent.seq);

    await expect(
      store.saveReports(run.id, "{}", "{}", {
        claimedBy: "worker-fence",
        fenceToken: 999,
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    await store.saveReports(run.id, "{\"a\":1}", "{\"b\":2}", fence);
    expect(await store.loadReportText(run.id, "impact")).toBe("{\"a\":1}");

    await expect(
      store.transitionRun(
        workspaceId,
        run.id,
        "completed",
        { completedAt: new Date().toISOString() },
        { claimedBy: "worker-fence", fenceToken: 999 },
      ),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const completed = await store.transitionRun(
      workspaceId,
      run.id,
      "completed",
      { completedAt: new Date().toISOString() },
      fence,
    );
    expect(completed.status).toBe("completed");
  });

  it("stale fences are rejected after a lease steal (H1/H2 review)", async () => {
    const run = await createRun("fence-steal");
    const lease = new Date(Date.now() + 60_000).toISOString();
    const first = await store.claimRun(workspaceId, run.id, "worker-old", lease);
    const oldFence = {
      claimedBy: "worker-old",
      fenceToken: first?.fenceToken ?? 0,
    };
    // Steal the lease: requeue after expiry, then claim by a new worker.
    const requeued = await store.requeueExpiredRun(
      workspaceId,
      run.id,
      new Date(Date.now() + 120_000).toISOString(),
    );
    expect(requeued?.status).toBe("queued");
    const second = await store.claimRun(
      workspaceId,
      run.id,
      "worker-new",
      lease,
    );
    const newFence = {
      claimedBy: "worker-new",
      fenceToken: second?.fenceToken ?? 0,
    };
    expect(newFence.fenceToken).toBeGreaterThan(oldFence.fenceToken);

    await expect(
      store.appendEvent(
        workspaceId,
        run.id,
        { type: "stage", stage: "stale" },
        oldFence,
      ),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    await expect(
      store.saveReports(run.id, "{\"stale\":1}", "{\"stale\":2}", oldFence),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    await expect(
      store.transitionRun(
        workspaceId,
        run.id,
        "completed",
        { completedAt: new Date().toISOString(), analysisId: sha("stale") },
        oldFence,
      ),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    // The current owner's writes still succeed; reports are untouched
    // by the rejected stale writes.
    await store.appendEvent(
      workspaceId,
      run.id,
      { type: "stage", stage: "owner" },
      newFence,
    );
    await store.saveReports(run.id, "{\"owner\":1}", "{\"owner\":2}", newFence);
    expect(await store.loadReportText(run.id, "impact")).toBe(
      "{\"owner\":1}",
    );
    // Fenced running→cancelled transition.
    const cancelled = await store.transitionRun(
      workspaceId,
      run.id,
      "cancelled",
      { completedAt: new Date().toISOString() },
      newFence,
    );
    expect(cancelled.status).toBe("cancelled");
  });

  it("fenced updateGitHubDelivery rejects stale claim owners (M1 review)", async () => {
    const deliveryId = randomUUID();
    const input = {
      deliveryId,
      workspaceId,
      installationId: 42,
      repositoryId: 9400 + Math.floor(Math.random() * 1_000_000),
      pullNumber: 21,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: 9400,
      headRepositoryId: null,
    };
    await store.recordGitHubDelivery(input);
    const lease = new Date(Date.now() + 60_000).toISOString();
    const first = await store.claimDelivery(deliveryId, "worker-old", lease);
    const oldFence = {
      claimedBy: "worker-old",
      fenceToken: first?.fenceToken ?? 0,
    };
    // Steal: expire + requeue, then claim by a new owner.
    await store.requeueExpiredDelivery(
      deliveryId,
      new Date(Date.now() + 120_000).toISOString(),
    );
    const second = await store.claimDelivery(deliveryId, "worker-new", lease);
    const newFence = {
      claimedBy: "worker-new",
      fenceToken: second?.fenceToken ?? 0,
    };
    await expect(
      store.updateGitHubDelivery(
        deliveryId,
        { state: "failed", lastErrorCode: "stale-write" },
        oldFence,
      ),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const still = await store.getGitHubDelivery(deliveryId);
    expect(still?.state).toBe("processing");
    expect(still?.lastErrorCode).not.toBe("stale-write");
    const updated = await store.updateGitHubDelivery(
      deliveryId,
      { state: "completed" },
      newFence,
    );
    expect(updated?.state).toBe("completed");
  });

  it("requeueExpiredRun cancels a flagged expired run (L2 review)", async () => {
    const run = await createRun("cancel-expired");
    const lease = new Date(Date.now() - 1000).toISOString();
    await store.claimRun(workspaceId, run.id, "worker-gone", lease);
    expect(await store.requestCancellation(workspaceId, run.id)).toBe(true);
    const result = await store.requeueExpiredRun(
      workspaceId,
      run.id,
      new Date().toISOString(),
    );
    expect(result?.status).toBe("cancelled");
    expect(result?.completedAt).not.toBeNull();
    const events = await store.listRunEvents(workspaceId, run.id, 0);
    expect(events.some((e) => e.code === "cancelled")).toBe(true);
  });

  it("records and lists security audit events", async () => {
    const marker = `audit-test-${randomUUID()}`;
    await store.recordAuditEvent({
      event: marker,
      workspaceId,
      tokenId: "tok-1",
      actor: "api",
      subjectId: "subj-1",
      data: { code: "test-code" },
    });
    const events = await store.listAuditEvents(50);
    const found = events.find((e) => e.event === marker);
    expect(found).toBeDefined();
    expect(found?.tokenId).toBe("tok-1");
    expect(found?.workspaceId).toBe(workspaceId);
    expect(found?.subjectId).toBe("subj-1");
  });

  it("runRetention respects dry-run and enforces age cutoffs", async () => {
    const now = new Date("2026-06-01T00:00:00.000Z");
    const daysAgo = (days: number): Date =>
      new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const pool = new pg.Pool({
      connectionString: DATABASE_URL as string,
    });
    // Old delivery (terminal, updated 40d ago) and fresh one.
    const oldDelivery = randomUUID();
    const freshDelivery = randomUUID();
    // Insert both first, THEN backdate: recording a later delivery
    // triggers the in-band prune for terminal rows older than 30d.
    for (const [deliveryId, repoId] of [
      [oldDelivery, 9500],
      [freshDelivery, 9501],
    ] as const) {
      await store.recordGitHubDelivery({
        deliveryId,
        workspaceId,
        installationId: 42,
        repositoryId: repoId + Math.floor(Math.random() * 1000),
        pullNumber: 1,
        action: "opened",
        draft: false,
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        baseRepositoryId: repoId,
        headRepositoryId: null,
      });
    }
    for (const [deliveryId, ageDays] of [
      [oldDelivery, 40],
      [freshDelivery, 2],
    ] as const) {
      await pool.query(
        `UPDATE github_deliveries SET state = 'completed', "updatedAt" = $1 WHERE "deliveryId" = $2`,
        [daysAgo(ageDays), deliveryId],
      );
    }
    // Old published outbox row + fresh published row + unpublished row.
    const oldOutboxId = randomUUID();
    const freshOutboxId = randomUUID();
    const pendingOutboxId = randomUUID();
    await pool.query(
      `INSERT INTO outbox_events ("id","workspaceId","aggregateType","aggregateId","jobKind","payload","publishedAt","createdAt")
       VALUES ($1,$2,'analysis-run','old-agg','analysis','{}'::jsonb,$3,$3),
              ($4,$2,'analysis-run','fresh-agg','analysis','{}'::jsonb,$5,$5),
              ($6,$2,'analysis-run','pending-agg','analysis','{}'::jsonb,NULL,$5)`,
      [
        oldOutboxId,
        workspaceId,
        daysAgo(10),
        freshOutboxId,
        daysAgo(1),
        pendingOutboxId,
      ],
    );
    // Old audit event (100d) + fresh audit marker.
    const oldAuditEvent = `old-audit-${randomUUID()}`;
    const freshAuditEvent = `fresh-audit-${randomUUID()}`;
    await store.recordAuditEvent({ event: oldAuditEvent });
    await store.recordAuditEvent({ event: freshAuditEvent });
    await pool.query(
      `UPDATE audit_events SET "createdAt" = $1 WHERE event = $2`,
      [daysAgo(100), oldAuditEvent],
    );
    try {
      const dry = await store.runRetention({ dryRun: true, now: now.toISOString() });
      expect(dry.dryRun).toBe(true);
      expect(dry.githubDeliveries).toBeGreaterThanOrEqual(1);
      expect(dry.outboxRows).toBeGreaterThanOrEqual(1);
      expect(dry.auditEvents).toBeGreaterThanOrEqual(1);
      // Dry-run deleted nothing.
      const dryCheck = await pool.query(
        'SELECT COUNT(*)::int AS n FROM github_deliveries WHERE "deliveryId" = $1',
        [oldDelivery],
      );
      expect(dryCheck.rows[0]?.n).toBe(1);

      const real = await store.runRetention({
        dryRun: false,
        now: now.toISOString(),
        batchSize: 1,
      });
      expect(real.dryRun).toBe(false);
      const deliveriesLeft = await pool.query(
        'SELECT "deliveryId" FROM github_deliveries WHERE "deliveryId" = ANY($1)',
        [[oldDelivery, freshDelivery]],
      );
      expect(
        deliveriesLeft.rows.map((r: { deliveryId: string }) => r.deliveryId),
      ).toEqual([freshDelivery]);
      const outboxLeft = await pool.query(
        'SELECT id FROM outbox_events WHERE id = ANY($1)',
        [[oldOutboxId, freshOutboxId, pendingOutboxId]],
      );
      const outboxIds = outboxLeft.rows.map((r: { id: string }) => r.id);
      expect(outboxIds).not.toContain(oldOutboxId);
      expect(outboxIds).toContain(freshOutboxId);
      expect(outboxIds).toContain(pendingOutboxId);
      const auditLeft = await pool.query(
        'SELECT event FROM audit_events WHERE event = ANY($1)',
        [[oldAuditEvent, freshAuditEvent]],
      );
      const auditEvents = auditLeft.rows.map((r: { event: string }) => r.event);
      expect(auditEvents).not.toContain(oldAuditEvent);
      expect(auditEvents).toContain(freshAuditEvent);
    } finally {
      await pool.query(
        'DELETE FROM github_deliveries WHERE "deliveryId" = ANY($1)',
        [[oldDelivery, freshDelivery]],
      );
      await pool.query(
        'DELETE FROM outbox_events WHERE id = ANY($1)',
        [[oldOutboxId, freshOutboxId, pendingOutboxId]],
      );
      await pool.query(
        'DELETE FROM audit_events WHERE event = ANY($1)',
        [[oldAuditEvent, freshAuditEvent]],
      );
      await pool.end();
    }
  });

  it("requestCancellation flags queued/running exactly once", async () => {
    const queuedRun = await createRun("cancel-flag-q");
    expect(
      await store.requestCancellation(workspaceId, queuedRun.id),
    ).toBe(true);
    expect(
      (await store.getRun(workspaceId, queuedRun.id))
        ?.cancelRequestedAt,
    ).not.toBeNull();
    expect(
      await store.requestCancellation(workspaceId, queuedRun.id),
    ).toBe(false);

    const runningRun = await createRun("cancel-flag-r");
    await store.claimRun(
      workspaceId,
      runningRun.id,
      "worker-fence",
      new Date(Date.now() + 60_000).toISOString(),
    );
    expect(
      await store.requestCancellation(workspaceId, runningRun.id),
    ).toBe(true);
    const cancelled = await store.transitionRun(
      workspaceId,
      runningRun.id,
      "cancelled",
      { completedAt: new Date().toISOString() },
    );
    expect(cancelled.status).toBe("cancelled");
    expect(
      await store.requestCancellation(workspaceId, runningRun.id),
    ).toBe(false);
    expect(
      await store.requestCancellation(workspaceId, randomUUID()),
    ).toBe(false);
  });
});
