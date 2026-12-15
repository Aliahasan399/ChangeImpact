import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileServerStore } from "@changeimpact/server-store";
import {
  E2E_DATA_DIR,
  E2E_REPO_DIR,
  E2E_ROOT,
  E2E_SEED_FILE,
} from "./seed.js";

/**
 * Seed a disposable server-data dir + fixture git repository + one
 * completed run (golden fixture E) before the web servers start.
 * Runs against the same file store the API process serves.
 */
export default async function globalSetup(): Promise<void> {
  // Temp-only fixed root (never a repo path); wiped again in teardown so
  // live seed tokens do not persist after the suite.
  await fs.rm(E2E_ROOT, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
  await fs.mkdir(E2E_REPO_DIR, { recursive: true });

  const git = (args: string[]): void => {
    const result = spawnSync("git", args, {
      cwd: E2E_REPO_DIR,
      shell: false,
      encoding: "utf8",
    });
    if (result.status !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr}`);
    }
  };
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "e2e@changeimpact.local"]);
  git(["config", "user.name", "ChangeImpact E2E"]);
  await fs.mkdir(path.join(E2E_REPO_DIR, "src"), { recursive: true });
  await fs.writeFile(
    path.join(E2E_REPO_DIR, "src", "a.ts"),
    "export const a = 1;\n",
    "utf8",
  );
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial"]);
  git(["branch", "base-ref"]);
  await fs.writeFile(
    path.join(E2E_REPO_DIR, "src", "a.ts"),
    "export const a = 2;\nexport const b = a + 1;\n",
    "utf8",
  );
  git(["add", "."]);
  git(["commit", "-q", "-m", "change a"]);

  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
  );
  const sub = (text: string): string =>
    text
      .replaceAll("ANALYSIS_ID", "a".repeat(64))
      .replaceAll("REPOSITORY_ID", "b".repeat(64))
      .replaceAll("ARTIFACT_DIGEST", "c".repeat(64))
      .replaceAll("GIT_VERSION", "2.55.0");
  const [impactRaw, changeRaw] = await Promise.all([
    fs.readFile(
      path.join(repoRoot, "fixtures/fixture-e/expected-impact-report.json"),
      "utf8",
    ),
    fs.readFile(
      path.join(repoRoot, "fixtures/fixture-c/expected-change-report.json"),
      "utf8",
    ),
  ]);
  const goldenImpact = sub(impactRaw);
  const goldenChange = sub(changeRaw);
  const parsed = JSON.parse(goldenImpact) as {
    findings: Array<{ id: string }>;
  };
  const firstFindingId = parsed.findings[0]?.id ?? "";

  const store = new FileServerStore(E2E_DATA_DIR);
  const meta = await store.init();
  const adminToken = (
    await store.createToken({
      workspaceId: meta.workspaceId,
      scopes: ["admin", "repo:read", "report:read", "analysis:run", "ai:invoke"],
      label: "e2e-admin",
      expiresAt: null,
    })
  ).rawToken;
  const readerToken = (
    await store.createToken({
      workspaceId: meta.workspaceId,
      scopes: ["repo:read", "report:read", "analysis:run"],
      label: "e2e-reader",
      expiresAt: null,
    })
  ).rawToken;
  const registered = await store.registerRepository({
    workspaceId: meta.workspaceId,
    canonicalPath: E2E_REPO_DIR,
    canonicalKey: E2E_REPO_DIR,
    gitRepositoryId: "b".repeat(64),
    displayName: "repo",
  });

  const created = await store.createRunIdempotent({
    workspaceId: meta.workspaceId,
    apiRepositoryId: registered.record.id,
    gitRepositoryId: "b".repeat(64),
    base: "base-sha",
    head: "head-sha",
    worktree: false,
    comparison: "direct",
    includeUntracked: false,
    requestHash: "b".repeat(64),
    idempotencyKeyHash: "d".repeat(64),
  });
  const seededRunId = created.record.id;
  await store.transitionRun(meta.workspaceId, seededRunId, "running");
  await store.saveReports(seededRunId, goldenImpact, goldenChange);
  await store.transitionRun(meta.workspaceId, seededRunId, "completed", {
    completedAt: new Date().toISOString(),
    analysisId: "a".repeat(64),
    partial: false,
    summary: {
      findingCount: 17,
      evidenceCount: 21,
      gapCount: 1,
      recommendationCount: 8,
      testGapCount: 10,
      riskAssessmentCount: 11,
    },
  });

  await fs.mkdir(E2E_ROOT, { recursive: true });
  await fs.writeFile(
    E2E_SEED_FILE,
    JSON.stringify({
      adminToken,
      readerToken,
      apiRepositoryId: registered.record.id,
      gitRepositoryId: "b".repeat(64),
      seededRunId,
      firstFindingId,
      baseRef: "base-ref",
      headRef: "main",
    }),
    { encoding: "utf8", mode: 0o600 },
  );
}
