import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { resolveScanConfig } from "@changeimpact/core";
import { FileServerStore } from "@changeimpact/server-store";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresServerStore } from "../src/index.js";

/**
 * File-store → PostgreSQL migration (ADR-035 R-C/A5, P8-2). Each run
 * uses its own freshly created+ migrated database so the suites are
 * deterministic on shared/reused servers. Skipped without
 * CHANGEIMPACT_TEST_DATABASE_URL (or DATABASE_URL).
 */

const ADMIN_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const describePg = ADMIN_URL ? describe : describe.skip;

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function createFreshDatabase(): Promise<{
  url: string;
  dbName: string;
}> {
  const admin = new URL(ADMIN_URL as string);
  const dbName = `ci_mig_${randomUUID().replace(/-/gu, "").slice(0, 12)}`;
  admin.pathname = `/${dbName}`;
  const url = admin.toString();
  const pool = new pg.Pool({ connectionString: ADMIN_URL as string });
  try {
    await pool.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await pool.end();
  }
  const packageDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  // Invoke the Prisma CLI through Node directly: spawning pnpm.cmd
  // without a shell is blocked on Windows (CVE-2024-27980).
  const prismaCli = path.join(
    packageDir,
    "node_modules",
    "prisma",
    "build",
    "index.js",
  );
  const result = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
    cwd: packageDir,
    env: { ...process.env, DATABASE_URL: url },
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed: ${result.error?.message ?? ""} ${(result.stderr ?? "").slice(-500)} ${(result.stdout ?? "").slice(-300)}`,
    );
  }
  return { url, dbName };
}

async function dropDatabase(dbName: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: ADMIN_URL as string });
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } finally {
    await pool.end();
  }
}

describePg("migrateFromFileStore (P8-2)", () => {
  let targetUrl: string;
  let targetDbName: string;
  let sourceDir: string;
  let targetArtifactsDir: string;
  let stores: PostgresServerStore[] = [];
  let workspaceId: string;
  let rawToken: string;
  let repositoryId: string;
  let completedRunId: string;
  let queuedRunId: string;
  let runningRunId: string;
  let waitingDeliveryId: string;
  let processingDeliveryId: string;
  let sourceTokensJson: string;
  let sourceRun2Json: string;

  function newTargetStore(): PostgresServerStore {
    const store = new PostgresServerStore({
      connectionString: targetUrl,
      dataDir: targetArtifactsDir,
    });
    stores.push(store);
    return store;
  }

  beforeAll(async () => {
    const fresh = await createFreshDatabase();
    targetUrl = fresh.url;
    targetDbName = fresh.dbName;

    sourceDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "changeimpact-mig-source-"),
    );
    targetArtifactsDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "changeimpact-mig-target-"),
    );

    const source = new FileServerStore(sourceDir);
    workspaceId = (await source.init()).workspaceId;
    const token = await source.createToken({
      workspaceId,
      scopes: ["admin", "repo:read"],
      label: "mig-fixture",
      expiresAt: null,
    });
    rawToken = token.rawToken;
    const repo = await source.registerRepository({
      workspaceId,
      canonicalPath: "/repos/mig",
      canonicalKey: "mig-key",
      gitRepositoryId: sha("mig-git"),
      displayName: "mig",
    });
    repositoryId = repo.record.id;

    const completed = await source.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("mig-git"),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha("mig-req-1"),
      idempotencyKeyHash: sha("mig-idem-1"),
      effectiveScanConfig: resolveScanConfig({}),
    });
    completedRunId = completed.record.id;
    await source.appendEvent(workspaceId, completedRunId, {
      type: "stage",
      stage: "one",
    });
    await source.transitionRun(workspaceId, completedRunId, "running", {
      startedAt: new Date().toISOString(),
    });
    await source.saveReports(
      completedRunId,
      "{\"impact\":1}",
      "{\"change\":2}",
    );
    await source.transitionRun(workspaceId, completedRunId, "completed", {
      completedAt: new Date().toISOString(),
      analysisId: sha("mig-analysis"),
      partial: false,
      summary: {
        findingCount: 1,
        evidenceCount: 0,
        gapCount: 0,
        recommendationCount: 0,
        testGapCount: 0,
        riskAssessmentCount: 0,
      },
    });

    const queued = await source.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("mig-git"),
      base: "a".repeat(40),
      head: "c".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha("mig-req-2"),
      idempotencyKeyHash: sha("mig-idem-2"),
      effectiveScanConfig: resolveScanConfig({}),
    });
    queuedRunId = queued.record.id;

    // Running at cutover: must import as queued (requeue) + seed.
    const running = await source.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repositoryId,
      gitRepositoryId: sha("mig-git"),
      base: "a".repeat(40),
      head: "e".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha("mig-req-3"),
      idempotencyKeyHash: sha("mig-idem-3"),
      effectiveScanConfig: resolveScanConfig({}),
    });
    runningRunId = running.record.id;
    await source.transitionRun(workspaceId, runningRunId, "running", {
      startedAt: new Date().toISOString(),
    });

    await source.recordGitHubDelivery({
      deliveryId: randomUUID(),
      workspaceId,
      installationId: 7,
      repositoryId: 555,
      pullNumber: 3,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: 555,
      headRepositoryId: null,
    });
    const waiting = await source.recordGitHubDelivery({
      deliveryId: randomUUID(),
      workspaceId,
      installationId: 7,
      repositoryId: 555,
      pullNumber: 4,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "d".repeat(40),
      baseRepositoryId: 555,
      headRepositoryId: null,
    });
    waitingDeliveryId = waiting.record.deliveryId;
    await source.updateGitHubDelivery(waitingDeliveryId, {
      state: "waiting-for-mirror",
    });
    // Processing at cutover: must import as queued (requeue) + seed.
    const processing = await source.recordGitHubDelivery({
      deliveryId: randomUUID(),
      workspaceId,
      installationId: 7,
      repositoryId: 555,
      pullNumber: 5,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "f".repeat(40),
      baseRepositoryId: 555,
      headRepositoryId: null,
    });
    processingDeliveryId = processing.record.deliveryId;
    await source.updateGitHubDelivery(processingDeliveryId, {
      state: "processing",
    });
    await source.putGitHubBinding({
      workspaceId,
      githubRepositoryId: 555,
      apiRepositoryId: repositoryId,
    });

    sourceTokensJson = await fs.readFile(
      path.join(sourceDir, "tokens.json"),
      "utf8",
    );
    sourceRun2Json = await fs.readFile(
      path.join(sourceDir, "runs", `${queuedRunId}.json`),
      "utf8",
    );
  }, 300_000);

  afterAll(async () => {
    for (const store of stores) {
      await store.close().catch(() => undefined);
    }
    stores = [];
    if (targetDbName !== undefined) {
      await dropDatabase(targetDbName).catch(() => undefined);
    }
    for (const dir of [sourceDir, targetArtifactsDir]) {
      if (dir !== undefined) {
        await fs.rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      }
    }
  });

  it("dry-run reports counts and writes nothing anywhere", async () => {
    const tokensBefore = await fs.readFile(
      path.join(sourceDir, "tokens.json"),
      "utf8",
    );
    const store = newTargetStore();
    const manifest = await store.migrateFromFileStore(sourceDir, {
      dryRun: true,
    });
    expect(manifest.dryRun).toBe(true);
    expect(manifest.applied).toBe(false);
    expect(manifest.verified).toBe(true);
    expect(manifest.conflicts).toEqual([]);
    expect(manifest.counts).toEqual({
      tokens: 1,
      repositories: 1,
      runs: 3,
      runEvents: 1,
      artifacts: 2,
      deliveries: 3,
      bindings: 1,
      outboxSeeded: 5,
    });
    expect(manifest.targetCountsAfter).toBeNull();

    // Target untouched (no meta row was minted) and source untouched.
    const pool = new pg.Pool({ connectionString: targetUrl });
    try {
      const res = await pool.query(
        'SELECT COUNT(*)::int AS n FROM server_meta',
      );
      expect(res.rows[0]?.n).toBe(0);
    } finally {
      await pool.end();
    }
    expect(
      await fs.readFile(path.join(sourceDir, "tokens.json"), "utf8"),
    ).toBe(tokensBefore);
  });

  it("live lock holder aborts via the race-guard probe", async () => {
    const lockPath = path.join(sourceDir, "store.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "t",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );
    try {
      const store = newTargetStore();
      const manifest = await store.migrateFromFileStore(sourceDir, {
        dryRun: true,
      });
      expect(manifest.applied).toBe(false);
      expect(manifest.conflicts).toContainEqual({
        entity: "source",
        key: "store.lock",
        reason: "source-in-use",
      });

      // Parseable lock with an unusable pid goes stale by age (R2):
      // backdate it past the 30s stale window and the probe passes.
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: "garbage", createdAt: "2020-01-01" }),
        "utf8",
      );
      const old = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, old, old);
      const stale = await store.migrateFromFileStore(sourceDir, {
        dryRun: true,
      });
      expect(
        stale.conflicts.some((c) => c.reason === "source-in-use"),
      ).toBe(false);
    } finally {
      await fs.rm(lockPath, { force: true });
    }
  });

  it("apply imports everything idempotently with verified counts", async () => {
    const store = newTargetStore();
    const manifest = await store.migrateFromFileStore(sourceDir, {
      dryRun: false,
    });
    expect(manifest.applied).toBe(true);
    expect(manifest.verified).toBe(true);
    expect(manifest.conflicts).toEqual([]);
    expect(manifest.targetCountsAfter).toEqual(manifest.counts);

    expect(await store.workspaceId()).toBe(workspaceId);
    const source = new FileServerStore(sourceDir);
    expect(await store.cursorKey()).toBe(await source.cursorKey());
    expect(await store.verifyToken(rawToken)).not.toBeNull();
    expect(
      (await store.getRepository(workspaceId, repositoryId))?.id,
    ).toBe(repositoryId);

    const completed = await store.getRun(workspaceId, completedRunId);
    expect(completed?.status).toBe("completed");
    expect(completed?.analysisId).toBe(sha("mig-analysis"));
    expect(completed?.events).toHaveLength(1);
    expect(await store.loadReportText(completedRunId, "impact")).toBe(
      "{\"impact\":1}",
    );
    expect(await store.loadReportText(completedRunId, "change")).toBe(
      "{\"change\":2}",
    );
    expect((await store.getRun(workspaceId, queuedRunId))?.status).toBe(
      "queued",
    );
    const remappedRun = await store.getRun(workspaceId, runningRunId);
    expect(remappedRun?.status).toBe("queued");
    expect(remappedRun?.startedAt).toBeNull();
    expect(
      (await store.getGitHubDelivery(waitingDeliveryId))?.state,
    ).toBe("waiting-for-mirror");
    expect(
      (await store.getGitHubDelivery(processingDeliveryId))?.state,
    ).toBe("queued");
    expect(
      (await store.getGitHubBinding(workspaceId, 555))?.apiRepositoryId,
    ).toBe(repositoryId);

    // Outbox seeded for non-terminal aggregates only (queued run +
    // queued/waiting deliveries), not the completed run.
    const pool = new pg.Pool({ connectionString: targetUrl });
    try {
      const seeded = await pool.query(
        'SELECT "aggregateType", "aggregateId" FROM outbox_events ORDER BY "aggregateType", "aggregateId"',
      );
      expect(seeded.rows).toHaveLength(5);
      expect(
        seeded.rows.some(
          (r: { aggregateType: string; aggregateId: string }) =>
            r.aggregateType === "analysis-run" &&
            r.aggregateId === queuedRunId,
        ),
      ).toBe(true);
      expect(
        seeded.rows.some(
          (r: { aggregateType: string; aggregateId: string }) =>
            r.aggregateType === "analysis-run" &&
            r.aggregateId === runningRunId,
        ),
      ).toBe(true);
      expect(
        seeded.rows.some(
          (r: { aggregateType: string; aggregateId: string }) =>
            r.aggregateType === "github-delivery" &&
            r.aggregateId === processingDeliveryId,
        ),
      ).toBe(true);
      expect(
        seeded.rows.some(
          (r: { aggregateId: string }) =>
            r.aggregateId === completedRunId,
        ),
      ).toBe(false);
    } finally {
      await pool.end();
    }

    // Re-apply converges: same manifest counts, no duplicate seeds.
    const again = await store.migrateFromFileStore(sourceDir, {
      dryRun: false,
    });
    expect(again.applied).toBe(true);
    expect(again.verified).toBe(true);
    expect(again.targetCountsAfter).toEqual(again.counts);
  });

  it("CLI argv: --manifest writes a clean manifest file", async () => {
    const cliEntry = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../apps/cli/dist/index.js",
    );
    const manifestPath = path.join(targetArtifactsDir, "manifest.json");
    const result = spawnSync(
      process.execPath,
      [
        cliEntry,
        "server",
        "migrate-storage",
        "--dry-run",
        "--source",
        sourceDir,
        "--database-url",
        targetUrl,
        "--manifest",
        manifestPath,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const text = await fs.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(text) as {
      counts: Record<string, number>;
      conflicts: unknown[];
    };
    expect(parsed.conflicts).toEqual([]);
    expect(parsed.counts.runs).toBe(3);
    expect(text).not.toContain(sourceDir);
    expect(text).not.toContain(rawToken);
    const source = new FileServerStore(sourceDir);
    expect(text).not.toContain(await source.cursorKey());
  }, 120_000);

  it("pre-seeded wrong-hash destination aborts dry-run and apply", async () => {
    const destFile = path.join(
      targetArtifactsDir,
      "reports",
      completedRunId,
      "impact.json",
    );
    const correct = await fs.readFile(destFile);
    await fs.writeFile(destFile, "{\"tampered\":true}", "utf8");
    try {
      const store = newTargetStore();
      const isDestConflict = (c: { entity: string; reason: string }): boolean =>
        c.entity === "artifact" && c.reason === "destination-hash-mismatch";
      const dry = await store.migrateFromFileStore(sourceDir, {
        dryRun: true,
      });
      expect(dry.conflicts.some(isDestConflict)).toBe(true);
      const applied = await store.migrateFromFileStore(sourceDir, {
        dryRun: false,
      });
      expect(applied.applied).toBe(false);
      expect(applied.conflicts.some(isDestConflict)).toBe(true);
    } finally {
      await fs.writeFile(destFile, correct);
    }
  });

  it("content conflict aborts all-or-nothing with a manifest entry", async () => {
    const tokens = JSON.parse(sourceTokensJson) as {
      tokens: Array<{ secretHash: string }>;
    };
    const mutated = {
      ...tokens,
      tokens: tokens.tokens.map((t) => ({
        ...t,
        secretHash: sha("mig-other-secret"),
      })),
    };
    await fs.writeFile(
      path.join(sourceDir, "tokens.json"),
      JSON.stringify(mutated),
      "utf8",
    );
    try {
      const store = newTargetStore();
      const manifest = await store.migrateFromFileStore(sourceDir, {
        dryRun: false,
      });
      expect(manifest.applied).toBe(false);
      expect(
        manifest.conflicts.some((c) => c.entity === "token"),
      ).toBe(true);
      // Original token still verifies: nothing was overwritten.
      expect(await store.verifyToken(rawToken)).not.toBeNull();
    } finally {
      await fs.writeFile(
        path.join(sourceDir, "tokens.json"),
        sourceTokensJson,
        "utf8",
      );
    }
  });

  it("corrupt source records abort fail-all before writes", async () => {
    await fs.writeFile(
      path.join(sourceDir, "runs", `${queuedRunId}.json`),
      "not json",
      "utf8",
    );
    try {
      const store = newTargetStore();
      const manifest = await store.migrateFromFileStore(sourceDir, {
        dryRun: false,
      });
      expect(manifest.applied).toBe(false);
      expect(manifest.conflicts.length).toBeGreaterThan(0);
      expect(await store.getRun(workspaceId, queuedRunId)).not.toBeNull();
    } finally {
      await fs.writeFile(
        path.join(sourceDir, "runs", `${queuedRunId}.json`),
        sourceRun2Json,
        "utf8",
      );
    }
  });

  it("target workspace mismatch aborts before any write", async () => {
    const fresh = await createFreshDatabase();
    const pool = new pg.Pool({ connectionString: fresh.url });
    try {
      await pool.query(
        `INSERT INTO server_meta (id, "workspaceId", "cursorKey", "createdAt", "updatedAt")
         VALUES (1, $1, $2, now(), now())`,
        [randomUUID(), "0".repeat(64)],
      );
    } finally {
      await pool.end();
    }
    const store = new PostgresServerStore({
      connectionString: fresh.url,
      dataDir: targetArtifactsDir,
    });
    stores.push(store);
    try {
      const manifest = await store.migrateFromFileStore(sourceDir, {
        dryRun: true,
      });
      expect(manifest.applied).toBe(false);
      expect(
        manifest.conflicts.some(
          (c) =>
            c.entity === "workspace" &&
            c.reason === "target-workspace-mismatch",
        ),
      ).toBe(true);
    } finally {
      await dropDatabase(fresh.dbName).catch(() => undefined);
    }
  }, 300_000);

  it("cursor-key mismatch aborts before writes", async () => {
    const fresh = await createFreshDatabase();
    const pool = new pg.Pool({ connectionString: fresh.url });
    try {
      await pool.query(
        `INSERT INTO server_meta (id, "workspaceId", "cursorKey", "createdAt", "updatedAt")
         VALUES (1, $1, $2, now(), now())`,
        [workspaceId, "0".repeat(64)],
      );
    } finally {
      await pool.end();
    }
    const store = new PostgresServerStore({
      connectionString: fresh.url,
      dataDir: targetArtifactsDir,
    });
    stores.push(store);
    try {
      const manifest = await store.migrateFromFileStore(sourceDir, {
        dryRun: true,
      });
      expect(manifest.applied).toBe(false);
      expect(
        manifest.conflicts.some(
          (c) =>
            c.entity === "workspace" &&
            c.reason === "cursor-key-mismatch",
        ),
      ).toBe(true);
    } finally {
      await dropDatabase(fresh.dbName).catch(() => undefined);
    }
  }, 300_000);
});
