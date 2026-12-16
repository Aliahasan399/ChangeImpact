import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let repoDir: string;
let store: FileServerStore;
let adminToken: string;
let readerToken: string;
let workspaceId: string;
let apiRepositoryId: string;
let baseSha: string;
let headSha: string;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Lifecycle Test",
  GIT_AUTHOR_EMAIL: "lifecycle@example.invalid",
  GIT_COMMITTER_NAME: "Lifecycle Test",
  GIT_COMMITTER_EMAIL: "lifecycle@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    shell: false,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function makeApp() {
  const config = loadApiConfig({ CHANGEIMPACT_SERVER_DATA_DIR: dir });
  const app = buildApp({
    store,
    config,
    audit: () => undefined,
  });
  await app.ready();
  return app;
}

async function pollRun(
  app: Awaited<ReturnType<typeof makeApp>>,
  runId: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 110_000;
  for (;;) {
    const res = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    if (body["status"] === "failed") {
      throw new Error(`analysis run failed: ${JSON.stringify(body)}`);
    }
    if (body["status"] === "completed") {
      return body;
    }
    if (Date.now() > deadline) throw new Error("run did not finish in time");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-lifecycle-"));
  repoDir = path.join(dir, "repo");
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, "init", "-q");
  await fs.writeFile(path.join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-qm", "base");
  baseSha = git(repoDir, "rev-parse", "HEAD");
  await fs.writeFile(
    path.join(repoDir, "b.ts"),
    'import { a } from "./a.js";\nexport const b = a + 1;\n',
    "utf8",
  );
  git(repoDir, "add", "-A");
  git(repoDir, "commit", "-qm", "head");
  headSha = git(repoDir, "rev-parse", "HEAD");

  store = new FileServerStore(dir);
  const meta = await store.init();
  workspaceId = meta.workspaceId;
  adminToken = (
    await store.createToken({
      workspaceId,
      scopes: ["admin", "repo:read", "analysis:run", "report:read"],
      label: "admin",
      expiresAt: null,
    })
  ).rawToken;
  readerToken = (
    await store.createToken({
      workspaceId,
      scopes: ["repo:read", "report:read"],
      label: "reader",
      expiresAt: null,
    })
  ).rawToken;
});

afterEach(async () => {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
});

async function registerRepo(app: Awaited<ReturnType<typeof makeApp>>): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/v1/repositories",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { path: repoDir },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json() as { id: string };
  apiRepositoryId = body.id;
  return body.id;
}

describe("analysis lifecycle (real Git)", () => {
  it("creates, completes, replays idempotently, and serves SSE replay", { timeout: 180_000 }, async () => {
    const app = await makeApp();
    await registerRepo(app);
    const body = {
      repositoryId: apiRepositoryId,
      base: baseSha,
      head: headSha,
      comparison: "direct",
    };
    const created = await app.inject({
      method: "POST",
      url: "/v1/analyses",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "idempotency-key": "lifecycle-key-1",
      },
      payload: body,
    });
    expect(created.statusCode).toBe(202);
    const run = created.json() as { id: string; status: string };
    expect(run.status).toBe("queued");

    const replay = await app.inject({
      method: "POST",
      url: "/v1/analyses",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "idempotency-key": "lifecycle-key-1",
      },
      payload: body,
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { id: string }).id).toBe(run.id);
    expect(replay.headers["idempotent-replayed"]).toBe("true");

    const conflict = await app.inject({
      method: "POST",
      url: "/v1/analyses",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "idempotency-key": "lifecycle-key-1",
      },
      payload: { ...body, base: headSha },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: "conflict" });

    const missingKey = await app.inject({
      method: "POST",
      url: "/v1/analyses",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: body,
    });
    expect(missingKey.statusCode).toBe(400);

    const completed = await pollRun(app, run.id);
    expect(completed["status"]).toBe("completed");
    expect(completed["analysisId"]).toMatch(/^[a-f0-9]{64}$/u);
    const summary = completed["summary"] as Record<string, number>;
    expect(summary["findingCount"]).toBeGreaterThanOrEqual(0);

    const events = await app.inject({
      method: "GET",
      url: `/v1/analyses/${run.id}/events`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(events.statusCode).toBe(200);
    expect(events.headers["content-type"]).toContain("text/event-stream");
    expect(events.body).toContain("event: stage");
    expect(events.body).toContain("event: done");
    await app.close();
  });

  it("streams live progress over a real socket until done", { timeout: 180_000 }, async () => {
    const app = await makeApp();
    await registerRepo(app);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const base = address.replace("127.0.0.1", "127.0.0.1");
    const createdRes = await fetch(`${base}/v1/analyses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        "idempotency-key": "live-sse-key",
      },
      body: JSON.stringify({
        repositoryId: apiRepositoryId,
        base: baseSha,
        head: headSha,
        comparison: "direct",
      }),
    });
    expect(createdRes.status).toBe(202);
    const run = (await createdRes.json()) as { id: string };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 110_000);
    try {
      const eventsRes = await fetch(`${base}/v1/analyses/${run.id}/events`, {
        headers: { authorization: `Bearer ${readerToken}` },
        signal: controller.signal,
      });
      expect(eventsRes.status).toBe(200);
      const reader = eventsRes.body?.getReader();
      if (reader === undefined) throw new Error("expected SSE body stream");
      const decoder = new TextDecoder();
      let received = "";
      const deadline = Date.now() + 110_000;
      while (!received.includes("event: done")) {
        if (Date.now() > deadline) throw new Error("SSE done not received");
        const chunk = await reader.read();
        if (chunk.done) break;
        received += decoder.decode(chunk.value, { stream: true });
      }
      expect(received).toContain("event: stage");
      expect(received).toContain("event: done");
      await reader.cancel().catch(() => undefined);
    } finally {
      clearTimeout(timer);
      controller.abort();
      await app.close();
    }
  });

  it("cancel: queued→200, running/terminal→409; unknown ids 404", { timeout: 120_000 }, async () => {
    const app = await makeApp();
    const repo = await registerRepo(app);
    await expect(
      app.inject({
        method: "POST",
        url: `/v1/analyses/${"00000000-0000-4000-8000-000000000000"}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    ).resolves.toMatchObject({ statusCode: 404 });

    const seed = async (keyHashChar: string) =>
      store.createRunIdempotent({
        workspaceId,
        apiRepositoryId: repo,
        gitRepositoryId: "a".repeat(64),
        base: baseSha,
        head: headSha,
        worktree: false,
        comparison: "direct",
        includeUntracked: false,
        requestHash: "b".repeat(64),
        idempotencyKeyHash: keyHashChar.repeat(64),
      });

    const queued = await seed("c");
    const cancelled = await app.inject({
      method: "POST",
      url: `/v1/analyses/${queued.record.id}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: "cancelled" });
    const again = await app.inject({
      method: "POST",
      url: `/v1/analyses/${queued.record.id}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(again.statusCode).toBe(409);

    const running = await seed("d");
    await store.transitionRun(workspaceId, running.record.id, "running");
    const runningCancel = await app.inject({
      method: "POST",
      url: `/v1/analyses/${running.record.id}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(runningCancel.statusCode).toBe(409);
    await app.close();
  });

  it("retry: dead-letter only, derives a fresh queued run", { timeout: 120_000 }, async () => {
    const app = await makeApp();
    const repo = await registerRepo(app);
    const seeded = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repo,
      gitRepositoryId: "a".repeat(64),
      base: baseSha,
      head: headSha,
      worktree: false,
      comparison: "direct",
      includeUntracked: false,
      requestHash: "b".repeat(64),
      idempotencyKeyHash: "e".repeat(64),
    });
    const early = await app.inject({
      method: "POST",
      url: `/v1/analyses/${seeded.record.id}/retry`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(early.statusCode).toBe(409);

    await store.transitionRun(workspaceId, seeded.record.id, "failed", {
      completedAt: new Date().toISOString(),
      errorCode: "dead-letter",
      deadLetterAt: new Date().toISOString(),
    });
    const retried = await app.inject({
      method: "POST",
      url: `/v1/analyses/${seeded.record.id}/retry`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(retried.statusCode).toBe(201);
    expect(retried.json().id).not.toBe(seeded.record.id);
    expect(retried.json().status).toBe("queued");

    // M3: working-tree dead-letter runs cannot be retried.
    const worktreeRun = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repo,
      gitRepositoryId: "a".repeat(64),
      base: baseSha,
      head: null,
      worktree: true,
      comparison: "direct",
      includeUntracked: false,
      requestHash: "b".repeat(64),
      idempotencyKeyHash: "f".repeat(64),
    });
    await store.transitionRun(workspaceId, worktreeRun.record.id, "failed", {
      completedAt: new Date().toISOString(),
      errorCode: "dead-letter",
      deadLetterAt: new Date().toISOString(),
    });
    const worktreeRetry = await app.inject({
      method: "POST",
      url: `/v1/analyses/${worktreeRun.record.id}/retry`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(worktreeRetry.statusCode).toBe(409);

    // M4: missing repository is rejected BEFORE creating a run.
    const orphanRun = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: "11111111-1111-4111-8111-111111111111",
      gitRepositoryId: "a".repeat(64),
      base: baseSha,
      head: headSha,
      worktree: false,
      comparison: "direct",
      includeUntracked: false,
      requestHash: "b".repeat(64),
      idempotencyKeyHash: "1".repeat(64),
    });
    await store.transitionRun(workspaceId, orphanRun.record.id, "failed", {
      completedAt: new Date().toISOString(),
      errorCode: "dead-letter",
      deadLetterAt: new Date().toISOString(),
    });
    const beforeOrphan = (
      await store.listRunIndex(workspaceId)
    ).length;
    const orphanRetry = await app.inject({
      method: "POST",
      url: `/v1/analyses/${orphanRun.record.id}/retry`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(orphanRetry.statusCode).toBe(409);
    expect((await store.listRunIndex(workspaceId)).length).toBe(
      beforeOrphan,
    );
    await app.close();
  });

  it("startup recovery marks interrupted runs failed (visible via API)", { timeout: 120_000 }, async () => {
    const app = await makeApp();
    const repo = await registerRepo(app);
    const seeded = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId: repo,
      gitRepositoryId: "a".repeat(64),
      base: baseSha,
      head: headSha,
      worktree: false,
      comparison: "direct",
      includeUntracked: false,
      requestHash: "b".repeat(64),
      idempotencyKeyHash: "e".repeat(64),
    });
    const recovered = await store.recoverInterruptedRuns(workspaceId);
    expect(recovered.recovered).toBe(1);
    const res = await app.inject({
      method: "GET",
      url: `/v1/analyses/${seeded.record.id}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "failed",
      errorCode: "interrupted",
    });
    await app.close();
  });

  it("reader scope cannot create analyses (403)", async () => {
    const app = await makeApp();
    const repo = await registerRepo(app);
    const res = await app.inject({
      method: "POST",
      url: "/v1/analyses",
      headers: {
        authorization: `Bearer ${readerToken}`,
        "idempotency-key": "reader-key",
      },
      payload: { repositoryId: repo, base: baseSha, head: headSha },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});
