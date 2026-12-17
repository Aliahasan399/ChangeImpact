import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readdirSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveScanConfig } from "@changeimpact/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostgresServerStore,
  createServerBackup,
  restoreServerBackup,
} from "../src/index.js";

const ADMIN_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const describePg = ADMIN_URL ? describe : describe.skip;

function withDatabase(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function createDatabase(admin: pg.Client, name: string): Promise<void> {
  await admin.query(`CREATE DATABASE "${name}"`);
}

async function dropDatabase(admin: pg.Client, name: string): Promise<void> {
  await admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
    [name],
  );
  await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
}

function migrate(databaseUrl: string, migrationCount = 4): void {
  const packageDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const prismaCli = path.join(
    packageDir,
    "node_modules",
    "prisma",
    "build",
    "index.js",
  );
  let args = [prismaCli, "migrate", "deploy"];
  let tempDir: string | undefined;
  if (migrationCount < 4) {
    tempDir = mkdtempSync(path.join(packageDir, ".tmp-partial-migrations-"));
    const tempPrisma = path.join(tempDir, "prisma");
    mkdirSync(path.join(tempPrisma, "migrations"), { recursive: true });
    copyFileSync(
      path.join(packageDir, "prisma", "schema.prisma"),
      path.join(tempPrisma, "schema.prisma"),
    );
    const migrationsSrc = path.join(packageDir, "prisma", "migrations");
    const dirs = readdirSync(migrationsSrc, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .slice(0, migrationCount);
    for (const dir of dirs) {
      cpSync(
        path.join(migrationsSrc, dir),
        path.join(tempPrisma, "migrations", dir),
        { recursive: true },
      );
    }
    copyFileSync(
      path.join(migrationsSrc, "migration_lock.toml"),
      path.join(tempPrisma, "migrations", "migration_lock.toml"),
    );
    copyFileSync(
      path.join(packageDir, "prisma.config.ts"),
      path.join(tempDir, "prisma.config.ts"),
    );
    args = [prismaCli, "migrate", "deploy"];
  }
  const result = spawnSync(process.execPath, args, {
    cwd: tempDir ?? packageDir,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl },
    encoding: "utf8",
  });
  if (tempDir !== undefined) {
    try {
      rmSync(tempDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    } catch {
      // Windows may briefly lock a temp directory after the Prisma child
      // exits; leaving it behind is harmless for the test outcome.
    }
  }
  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed for test database\n${result.stdout}\n${result.stderr}`,
    );
  }
}

describePg("PostgreSQL backup/restore (disposable PostgreSQL + pg_dump/pg_restore)", () => {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.toLowerCase();
  const sourceName = `ci_backup_src_${suffix}`;
  const targetName = `ci_backup_dst_${suffix}`;
  const sourceUrl = ADMIN_URL ? withDatabase(ADMIN_URL, sourceName) : "";
  const targetUrl = ADMIN_URL ? withDatabase(ADMIN_URL, targetName) : "";
  let admin: pg.Client;
  let tempRoot: string;
  let sourceArtifacts: string;
  let sourceStore: PostgresServerStore;
  let workspaceId: string;
  let runId: string;
  let backupDir: string;
  let impactText: string;
  let changeText: string;
  let manifest: Awaited<ReturnType<typeof createServerBackup>>;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL as string });
    await admin.connect();
    await createDatabase(admin, sourceName);
    migrate(sourceUrl);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-backup-test-"));
    sourceArtifacts = path.join(tempRoot, "source-artifacts");
    await fs.mkdir(sourceArtifacts, { recursive: true });
    sourceStore = new PostgresServerStore({
      connectionString: sourceUrl,
      dataDir: sourceArtifacts,
    });
    workspaceId = (await sourceStore.init()).workspaceId;
    const registered = await sourceStore.registerRepository({
      workspaceId,
      canonicalPath: "/repos/backup-demo",
      canonicalKey: `backup-demo-${suffix}`,
      gitRepositoryId: "a".repeat(64),
      displayName: "backup-demo",
    });
    const repoId = registered.record.id;
    await sourceStore.createToken({
      workspaceId,
      scopes: ["admin", "repo:read", "report:read"],
      label: "backup-test",
      expiresAt: null,
    });
    const run = await sourceStore.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repoId,
      gitRepositoryId: "a".repeat(64),
      base: "a".repeat(40),
      head: "b".repeat(40),
      worktree: false,
      comparison: "merge-base",
      includeUntracked: false,
      requestHash: sha(`backup-request-${suffix}`),
      idempotencyKeyHash: sha(`backup-idem-${suffix}`),
      effectiveScanConfig: resolveScanConfig({}),
    });
    runId = run.record.id;
    await sourceStore.transitionRun(workspaceId, runId, "running");
    impactText = JSON.stringify({ schemaVersion: "impact-report@1.0", marker: "restored-report" });
    changeText = JSON.stringify({ schemaVersion: "change-report@1.0", marker: "restored-change" });
    await sourceStore.saveReports(runId, impactText, changeText);
    await sourceStore.transitionRun(workspaceId, runId, "completed", {
      completedAt: new Date("2026-12-17T00:00:00.000Z").toISOString(),
      analysisId: "d".repeat(64),
      partial: false,
      summary: {
        findingCount: 0,
        evidenceCount: 0,
        gapCount: 0,
        recommendationCount: 0,
        testGapCount: 0,
        riskAssessmentCount: 0,
      },
    });
    await sourceStore.close();
    await createDatabase(admin, targetName);
  }, 120_000);

  afterAll(async () => {
    await sourceStore?.close().catch(() => undefined);
    if (admin !== undefined) {
      await dropDatabase(admin, sourceName).catch(() => undefined);
      await dropDatabase(admin, targetName).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
    if (tempRoot !== undefined) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });

  it("creates a manifest-hashed backup without secrets or host paths", async () => {
    backupDir = path.join(tempRoot, "backup");
    manifest = await createServerBackup({
      databaseUrl: sourceUrl,
      artifactsDir: sourceArtifacts,
      outputDir: backupDir,
      now: new Date("2026-12-17T01:00:00.000Z"),
    });
    expect(manifest.schemaVersion).toBe("changeimpact-backup@1");
    expect(manifest.toolVersion).toBe("1.0.0");
    expect(manifest.createdAt).toBe("2026-12-17T01:00:00.000Z");
    expect(manifest.migrations.length).toBe(4);
    expect(manifest.tableCounts.server_meta).toBe(1);
    expect(manifest.tableCounts.analysis_runs).toBeGreaterThanOrEqual(1);
    expect(manifest.tableCounts.artifact_records).toBe(2);
    expect(manifest.artifactRecords).toBe(2);
    expect(manifest.artifacts.map((item) => item.path)).toEqual([
      `reports/${runId}/change.json`,
      `reports/${runId}/impact.json`,
    ]);
    expect(manifest.dump.sha256).toMatch(/^[0-9a-f]{64}$/u);
    const raw = await fs.readFile(path.join(backupDir, "manifest.json"), "utf8");
    expect(raw).not.toContain("postgresql://");
    expect(raw).not.toContain("pw");
    expect(raw).not.toContain(path.resolve(sourceArtifacts));
    expect(raw).not.toContain(tempRoot);
  }, 60_000);

  it("refuses an existing backup output directory", async () => {
    await expect(
      createServerBackup({
        databaseUrl: sourceUrl,
        artifactsDir: sourceArtifacts,
        outputDir: backupDir,
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("rejects a corrupted dump before touching the target database", async () => {
    const corruptBackup = path.join(tempRoot, "corrupt-backup");
    await fs.cp(backupDir, corruptBackup, { recursive: true });
    const dumpPath = path.join(corruptBackup, "database.dump");
    const bytes = await fs.readFile(dumpPath);
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    await fs.writeFile(dumpPath, bytes);
    await expect(
      restoreServerBackup({
        backupDir: corruptBackup,
        targetDatabaseUrl: targetUrl,
        targetArtifactsDir: path.join(tempRoot, "corrupt-target-artifacts"),
      }),
    ).rejects.toMatchObject({ code: "STORE_CORRUPT" });
    const client = new pg.Client({ connectionString: targetUrl });
    await client.connect();
    try {
      const tables = await client.query(
        "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
      );
      expect((tables.rows[0] as { n: number }).n).toBe(0);
    } finally {
      await client.end();
    }
  });

  it("rejects a tampered artifact, unsafe manifest path, and non-empty target artifacts directory", async () => {
    const tampered = path.join(tempRoot, "tampered-backup");
    await fs.cp(backupDir, tampered, { recursive: true });
    await fs.appendFile(
      path.join(tampered, "artifacts", "reports", runId, "impact.json"),
      "tampered",
      "utf8",
    );
    await expect(
      restoreServerBackup({
        backupDir: tampered,
        targetDatabaseUrl: targetUrl,
        targetArtifactsDir: path.join(tempRoot, "tampered-target-artifacts"),
      }),
    ).rejects.toMatchObject({ code: "STORE_CORRUPT" });

    const unsafe = path.join(tempRoot, "unsafe-backup");
    await fs.cp(backupDir, unsafe, { recursive: true });
    const unsafeManifest = JSON.parse(
      await fs.readFile(path.join(unsafe, "manifest.json"), "utf8"),
    ) as { artifacts: Array<{ path: string }> };
    unsafeManifest.artifacts[0] = { ...unsafeManifest.artifacts[0], path: "../escape.json" };
    await fs.writeFile(
      path.join(unsafe, "manifest.json"),
      `${JSON.stringify(unsafeManifest, null, 2)}\n`,
      "utf8",
    );
    await expect(
      restoreServerBackup({
        backupDir: unsafe,
        targetDatabaseUrl: targetUrl,
        targetArtifactsDir: path.join(tempRoot, "unsafe-target-artifacts"),
      }),
    ).rejects.toMatchObject({ code: "STORE_CORRUPT" });

    const nonEmptyTargetArtifacts = path.join(tempRoot, "non-empty-target-artifacts");
    await fs.mkdir(nonEmptyTargetArtifacts, { recursive: true });
    await fs.writeFile(path.join(nonEmptyTargetArtifacts, "keep.txt"), "keep", "utf8");
    await expect(
      restoreServerBackup({
        backupDir,
        targetDatabaseUrl: targetUrl,
        targetArtifactsDir: nonEmptyTargetArtifacts,
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    expect(await fs.readFile(path.join(nonEmptyTargetArtifacts, "keep.txt"), "utf8")).toBe("keep");
  });

  it("restores into a new database and verifies migrations, counts, artifacts, and a readable report", async () => {
    const targetArtifacts = path.join(tempRoot, "target-artifacts");
    await fs.mkdir(targetArtifacts, { recursive: true });
    const result = await restoreServerBackup({
      backupDir,
      targetDatabaseUrl: targetUrl,
      targetArtifactsDir: targetArtifacts,
    });
    expect(result).toMatchObject({
      ok: true,
      schemaVersion: "changeimpact-backup@1",
      migrations: 4,
      tables: 11,
      artifactRecords: 2,
      artifacts: 2,
    });
    expect(result.tableRows).toBeGreaterThanOrEqual(4);
    expect(
      await fs.readFile(path.join(targetArtifacts, "reports", runId, "impact.json"), "utf8"),
    ).toBe(impactText);
    expect(
      await fs.readFile(path.join(targetArtifacts, "reports", runId, "change.json"), "utf8"),
    ).toBe(changeText);

    const restoredStore = new PostgresServerStore({
      connectionString: targetUrl,
      dataDir: targetArtifacts,
    });
    try {
      expect((await restoredStore.init()).workspaceId).toBe(workspaceId);
      await restoredStore.validateReady();
      expect(await restoredStore.loadReportText(runId, "impact")).toBe(impactText);
      expect(await restoredStore.loadReportText(runId, "change")).toBe(changeText);
    } finally {
      await restoredStore.close();
    }
  }, 60_000);

  it("drills restore-to-previous-version: backup at 3 migrations, restore, migrate forward, verify report", async () => {
    const prevSourceName = `ci_backup_prev_src_${suffix}`;
    const prevTargetName = `ci_backup_prev_dst_${suffix}`;
    const prevSourceUrl = withDatabase(ADMIN_URL as string, prevSourceName);
    const prevTargetUrl = withDatabase(ADMIN_URL as string, prevTargetName);
    await createDatabase(admin, prevSourceName);
    try {
      migrate(prevSourceUrl, 3);
      const prevArtifacts = path.join(tempRoot, "prev-artifacts");
      await fs.mkdir(prevArtifacts, { recursive: true });
      const prevStore = new PostgresServerStore({
        connectionString: prevSourceUrl,
        dataDir: prevArtifacts,
      });
      let prevRunId: string;
      let prevWorkspaceId: string;
      try {
        prevWorkspaceId = (await prevStore.init()).workspaceId;
        const registered = await prevStore.registerRepository({
          workspaceId: prevWorkspaceId,
          canonicalPath: "/repos/prev-demo",
          canonicalKey: `prev-demo-${suffix}`,
          gitRepositoryId: "e".repeat(64),
          displayName: "prev-demo",
        });
        const run = await prevStore.createRunIdempotent({
          workspaceId: prevWorkspaceId,
          apiRepositoryId: registered.record.id,
          gitRepositoryId: "e".repeat(64),
          base: "a".repeat(40),
          head: "b".repeat(40),
          worktree: false,
          comparison: "merge-base",
          includeUntracked: false,
          requestHash: sha(`prev-request-${suffix}`),
          idempotencyKeyHash: sha(`prev-idem-${suffix}`),
          effectiveScanConfig: resolveScanConfig({}),
        });
        prevRunId = run.record.id;
        await prevStore.transitionRun(prevWorkspaceId, prevRunId, "running");
        await prevStore.saveReports(prevRunId, impactText, changeText);
        await prevStore.transitionRun(prevWorkspaceId, prevRunId, "completed", {
          completedAt: new Date("2026-12-17T00:00:00.000Z").toISOString(),
          analysisId: "1".repeat(64),
          partial: false,
          summary: {
            findingCount: 0,
            evidenceCount: 0,
            gapCount: 0,
            recommendationCount: 0,
            testGapCount: 0,
            riskAssessmentCount: 0,
          },
        });
      } finally {
        await prevStore.close();
      }

      const prevBackup = path.join(tempRoot, "prev-backup");
      const prevManifest = await createServerBackup({
        databaseUrl: prevSourceUrl,
        artifactsDir: prevArtifacts,
        outputDir: prevBackup,
      });
      expect(prevManifest.migrations.length).toBe(3);
      expect(prevManifest.tableCounts["audit_events"]).toBeUndefined();
      expect(prevManifest.tableCounts["server_meta"]).toBe(1);

      await createDatabase(admin, prevTargetName);
      const prevTargetArtifacts = path.join(tempRoot, "prev-target-artifacts");
      const restored = await restoreServerBackup({
        backupDir: prevBackup,
        targetDatabaseUrl: prevTargetUrl,
        targetArtifactsDir: prevTargetArtifacts,
      });
      expect(restored.migrations).toBe(3);
      expect(restored.tables).toBe(10);

      // Forward migration brings the restored previous-version database to
      // the current schema (adds audit_events), then the current binary
      // passes readiness and reads the restored report.
      migrate(prevTargetUrl, 4);
      const upgradedStore = new PostgresServerStore({
        connectionString: prevTargetUrl,
        dataDir: prevTargetArtifacts,
      });
      try {
        expect((await upgradedStore.init()).workspaceId).toBe(prevWorkspaceId);
        await upgradedStore.validateReady();
        expect(await upgradedStore.loadReportText(prevRunId, "impact")).toBe(impactText);
      } finally {
        await upgradedStore.close();
      }
    } finally {
      await dropDatabase(admin, prevSourceName).catch(() => undefined);
      await dropDatabase(admin, prevTargetName).catch(() => undefined);
    }
  }, 120_000);

  it("refuses a non-empty target database", async () => {
    await expect(
      restoreServerBackup({
        backupDir,
        targetDatabaseUrl: targetUrl,
        targetArtifactsDir: path.join(tempRoot, "another-target-artifacts"),
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("accepts and restores a verified backup copy after a simulated offsite copy", async () => {
    const copiedBackup = path.join(tempRoot, "copied-backup");
    await fs.cp(backupDir, copiedBackup, { recursive: true });
    const files = await fs.readdir(copiedBackup);
    expect(files.sort()).toEqual(["artifacts", "database.dump", "manifest.json"]);
    const raw = await fs.readFile(path.join(copiedBackup, "manifest.json"), "utf8");
    expect(JSON.parse(raw)).toEqual(manifest);

    const copiedTargetName = `ci_backup_copied_${suffix}`;
    const copiedTargetUrl = withDatabase(ADMIN_URL as string, copiedTargetName);
    await createDatabase(admin, copiedTargetName);
    try {
      const copiedTargetArtifacts = path.join(tempRoot, "copied-target-artifacts");
      const restored = await restoreServerBackup({
        backupDir: copiedBackup,
        targetDatabaseUrl: copiedTargetUrl,
        targetArtifactsDir: copiedTargetArtifacts,
      });
      expect(restored).toMatchObject({ ok: true, migrations: 4, artifacts: 2, artifactRecords: 2 });
      expect(
        await fs.readFile(path.join(copiedTargetArtifacts, "reports", runId, "impact.json"), "utf8"),
      ).toBe(impactText);
    } finally {
      await dropDatabase(admin, copiedTargetName).catch(() => undefined);
    }
  });
});
