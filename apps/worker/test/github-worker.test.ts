import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AnalysisService,
  GitHubDispatcher,
  loadApiConfig,
} from "@changeimpact/api";
import { PostgresServerStore } from "@changeimpact/postgres-store";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * GitHub worker path over PostgreSQL (P8-3 review M5): claim-based
 * processing, per-invocation publication exclusivity, and scanner
 * due-gates, exercised with a fake GitHub REST client (mirroring
 * apps/api/test/github-pr-analysis.test.ts). Skipped without a
 * database URL.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ??
  process.env["DATABASE_URL"];
const describePg = DATABASE_URL ? describe : describe.skip;

const SECRET = "whsec-worker-test";
const REPO_ID = 111;
const INSTALLATION_ID = 77;
const HEADERS = { "x-github-api-version": "2022-11-28" };

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

interface FakeCheck {
  id: number;
  name: string;
  external_id: string | null;
  status: string;
  conclusion: string | null;
  annotations: unknown[];
}

const fake = {
  headSha: "",
  checks: [] as FakeCheck[],
  comments: [] as Array<{ id: number; body: string }>,
  nextCheckId: 9001,
  nextCommentId: 5001,
  tokenCalls: 0,
};

let fakeBaseSha = "";
let gatePromise: Promise<void> | null = null;
let releaseGate: (() => void) | null = null;
let gatePassed = false;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...HEADERS },
  });
}

async function fakeGitHubFetch(
  url: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const target = String(url);
  const method = init?.method ?? "GET";

  if (target.endsWith("/access_tokens")) {
    fake.tokenCalls += 1;
    if (gatePromise !== null && !gatePassed) {
      gatePassed = true;
      await gatePromise;
    }
    return json(201, {
      token: "ghs_fake_token",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  if (target.includes("/pulls/")) {
    return json(200, {
      head: { sha: fake.headSha },
      base: { sha: fakeBaseSha },
      state: "open",
      draft: false,
    });
  }
  if (target.includes("/check-runs") && method === "GET") {
    const mine = fake.checks.filter((c) => c.name === "ChangeImpact");
    return json(200, {
      total_count: mine.length,
      check_runs: mine.map((c) => ({
        id: c.id,
        name: c.name,
        external_id: c.external_id,
        status: c.status,
      })),
    });
  }
  if (target.includes("/check-runs") && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      name: string;
      external_id?: string;
      status: string;
      conclusion?: string;
      output?: { annotations?: unknown[] };
    };
    const created: FakeCheck = {
      id: fake.nextCheckId,
      name: body.name,
      external_id: body.external_id ?? null,
      status: body.status,
      conclusion: body.conclusion ?? null,
      annotations: body.output?.annotations ?? [],
    };
    fake.nextCheckId += 1;
    fake.checks.push(created);
    return json(201, { id: created.id });
  }
  if (target.includes("/check-runs/") && method === "PATCH") {
    const id = Number(target.split("/check-runs/")[1]);
    const found = fake.checks.find((c) => c.id === id);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      status?: string;
      conclusion?: string;
      output?: { annotations?: unknown[] };
    };
    if (found !== undefined) {
      if (body.status !== undefined) found.status = body.status;
      if (body.conclusion !== undefined) found.conclusion = body.conclusion;
      if (body.output?.annotations !== undefined) {
        found.annotations = [...found.annotations, ...body.output.annotations];
      }
    }
    return json(200, { id });
  }
  if (target.includes("/issues/comments/") && method === "GET") {
    const id = Number(target.split("/issues/comments/")[1]?.split("?")[0]);
    const found = fake.comments.find((c) => c.id === id);
    return found !== undefined
      ? json(200, { ...found, user: { login: "changeimpact[bot]" } })
      : json(404, { message: "not found" });
  }
  if (target.includes("/issues/comments/") && method === "PATCH") {
    const id = Number(target.split("/issues/comments/")[1]?.split("?")[0]);
    const found = fake.comments.find((c) => c.id === id);
    const body = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
    if (found === undefined) return json(404, { message: "not found" });
    if (body.body !== undefined) found.body = body.body;
    return json(200, { id: found.id });
  }
  const pathOnly = target.split("?")[0] ?? target;
  if (pathOnly.includes("/issues/") && pathOnly.endsWith("/comments") && method === "GET") {
    return json(
      200,
      fake.comments.map((c) => ({ ...c, user: { login: "changeimpact[bot]" } })),
    );
  }
  if (pathOnly.includes("/issues/") && pathOnly.endsWith("/comments") && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { body?: string };
    const created = { id: fake.nextCommentId, body: body.body ?? "" };
    fake.nextCommentId += 1;
    fake.comments.push(created);
    return json(201, created);
  }
  return json(404, { message: "not found" });
}

describePg("GitHubDispatcher worker path over PostgreSQL", () => {
  let dir: string;
  let store: PostgresServerStore;
  let dispatcher: GitHubDispatcher;
  let analysisService: AnalysisService;
  let githubConfig: ConstructorParameters<typeof GitHubDispatcher>[2];
  let workspaceId: string;
  let baseSha: string;
  let headSha: string;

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

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-gh-worker-"));
    const mirrorDir = path.join(dir, "mirror");
    await fs.mkdir(mirrorDir, { recursive: true });
    git(mirrorDir, ["init", "-q"]);
    git(mirrorDir, ["config", "user.email", "test@example.invalid"]);
    git(mirrorDir, ["config", "user.name", "Worker Test"]);
    await fs.writeFile(path.join(mirrorDir, "a.ts"), "export const x = 1;\n", "utf8");
    git(mirrorDir, ["add", "."]);
    git(mirrorDir, ["commit", "-q", "-m", "one"]);
    baseSha = git(mirrorDir, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(mirrorDir, "a.ts"), "export const x = 2;\n", "utf8");
    git(mirrorDir, ["add", "."]);
    git(mirrorDir, ["commit", "-q", "-m", "two"]);
    headSha = git(mirrorDir, ["rev-parse", "HEAD"]);
    fake.headSha = headSha;
    fakeBaseSha = baseSha;

    store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    workspaceId = (await store.init()).workspaceId;
    const repo = await store.registerRepository({
      workspaceId,
      canonicalPath: path.resolve(mirrorDir),
      canonicalKey: `gh-worker-${randomUUID()}`,
      gitRepositoryId: "c".repeat(64),
      displayName: "mirror",
    });
    await store.putGitHubBinding({
      workspaceId,
      githubRepositoryId: REPO_ID,
      apiRepositoryId: repo.record.id,
    });

    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: dir,
      CHANGEIMPACT_STORAGE: "postgres",
      DATABASE_URL: DATABASE_URL as string,
      CHANGEIMPACT_GITHUB_WEBHOOK_SECRET: SECRET,
      CHANGEIMPACT_GITHUB_APP_ID: "99",
      CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY_PEM.replace(/\n/gu, "\\n"),
      CHANGEIMPACT_GITHUB_FAIL_ON: "critical",
    });
    if (config.github === undefined) throw new Error("github config missing");
    githubConfig = config.github;
    analysisService = new AnalysisService(store, 2, () => undefined, {
      queueMode: false,
    });
    dispatcher = new GitHubDispatcher(store, analysisService, config.github, () => undefined, {
      fetchFn: fakeGitHubFetch as unknown as typeof fetch,
    });
  }, 120_000);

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

  async function recordDelivery(pullNumber: number): Promise<string> {
    const deliveryId = randomUUID();
    await store.recordGitHubDelivery({
      deliveryId,
      workspaceId,
      installationId: INSTALLATION_ID,
      repositoryId: REPO_ID,
      pullNumber,
      action: "opened",
      draft: false,
      baseSha,
      headSha,
      baseRepositoryId: REPO_ID,
      headRepositoryId: 555,
    });
    return deliveryId;
  }

  it("processes a claimed delivery end-to-end and publishes once", async () => {
    const deliveryId = await recordDelivery(12);
    expect(await dispatcher.processDeliveryById(deliveryId, "worker-test")).toBe(true);
    const after = await store.getGitHubDelivery(deliveryId, workspaceId);
    expect(after?.state).toBe("completed");
    expect(after?.runId).not.toBeNull();
    expect(after?.publishedAt ?? null).not.toBeNull();
    expect(fake.checks.length).toBeGreaterThanOrEqual(1);
    expect(fake.comments).toHaveLength(1);
    // Second claim attempt loses (already terminal).
    expect(await dispatcher.processDeliveryById(deliveryId, "worker-test")).toBe(false);
  }, 180_000);

  it("publishById serializes same-process publishes per PR (H1)", async () => {
    const deliveryId = await recordDelivery(13);
    const lease = new Date(Date.now() + 60_000).toISOString();
    await store.claimDelivery(deliveryId, "setup", lease);
    await store.updateGitHubDelivery(deliveryId, {
      state: "completed",
      outcome: {
        kind: "unsupported",
        reason: "mirror-missing-commit",
        conclusion: "neutral",
      },
    });
    const record = await store.getGitHubDelivery(deliveryId, workspaceId);
    if (record === null) throw new Error("delivery missing");

    // Fresh dispatcher: empty token cache so the gate below really
    // blocks the first publish inside its token fetch.
    const freshDispatcher = new GitHubDispatcher(
      store,
      analysisService,
      githubConfig,
      () => undefined,
      { fetchFn: fakeGitHubFetch as unknown as typeof fetch },
    );
    fake.tokenCalls = 0;
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    gatePassed = false;
    const first = freshDispatcher.publishById(record, "worker-test");
    // Wait until the first publish is inside its (gated) token fetch.
    for (let i = 0; i < 100 && fake.tokenCalls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = await freshDispatcher.publishById(record, "worker-test");
    expect(second).toBe(false);
    releaseGate?.();
    gatePromise = null;
    expect(await first).toBe(true);
  }, 120_000);

  it("scanOnce enqueues only due deliveries", async () => {
    const retryId = await recordDelivery(14);
    const retryLease = new Date(Date.now() + 60_000).toISOString();
    await store.claimDelivery(retryId, "setup", retryLease);
    await store.updateGitHubDelivery(retryId, {
      state: "queued",
      lastErrorCode: "github_network",
      nextRetryAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const dueId = await recordDelivery(15);
    const waitingId = await recordDelivery(16);
    await store.updateGitHubDelivery(waitingId, {
      state: "waiting-for-mirror",
    });

    const enqueued: string[] = [];
    await dispatcher.scanOnce({
      enqueueDelivery: async (id) => {
        enqueued.push(id);
      },
      enqueuePublish: async () => undefined,
    });
    expect(enqueued).toContain(dueId);
    expect(enqueued).not.toContain(retryId);
    expect(enqueued).not.toContain(waitingId);
  }, 120_000);
});
