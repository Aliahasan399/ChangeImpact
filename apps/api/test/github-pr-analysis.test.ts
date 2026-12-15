import { spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";
import type { GitHubDispatcher } from "../src/github-dispatcher.js";

const SECRET = "whsec-test-secret";
const REPO_ID = 111;
const INSTALLATION_ID = 77;
const HEADERS = { "x-github-api-version": "2022-11-28" };

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

let dir: string;
let repoDir: string;
let store: FileServerStore;
let workspaceId: string;
let apiRepositoryId: string;
let baseSha: string;
let headSha: string;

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
    return json(201, {
      token: "ghs_fake_token",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  if (target.includes("/pulls/")) {
    return json(200, {
      head: { sha: fake.headSha },
      base: { sha: baseSha },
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

function git(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repoDir, shell: false, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function writeFile(rel: string, content: string): Promise<void> {
  const dest = path.join(repoDir, ...rel.split("/"));
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, content, "utf8");
}

function sign(body: string): string {
  return `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
}

let deliveryCounter = 0;
function nextDeliveryId(): string {
  deliveryCounter += 1;
  return `123e4567-e89b-42d3-a456-${String(deliveryCounter).padStart(12, "0")}`;
}

function prBody(input: {
  action: string;
  draft: boolean;
  head: string;
  base: string;
}): string {
  return JSON.stringify({
    action: input.action,
    pull_request: {
      number: 12,
      draft: input.draft,
      head: { sha: input.head, repo: { id: 555, full_name: "fork/repo" } },
      base: { sha: input.base, repo: { id: REPO_ID, full_name: "owner/repo" } },
    },
    repository: { id: REPO_ID, full_name: "owner/repo" },
    installation: { id: INSTALLATION_ID },
  });
}

async function deliver(
  app: Awaited<ReturnType<typeof makeApp>>,
  body: string,
  deliveryId: string,
): Promise<{ status: number; body: unknown }> {
  const res = await app.inject({
    method: "POST",
    url: "/v1/github/webhook",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": sign(body),
      "x-github-delivery": deliveryId,
      "x-github-event": "pull_request",
    },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as unknown };
}

async function makeApp() {
  const config = loadApiConfig({
    CHANGEIMPACT_SERVER_DATA_DIR: dir,
    CHANGEIMPACT_GITHUB_WEBHOOK_SECRET: SECRET,
    CHANGEIMPACT_GITHUB_APP_ID: "99",
    CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY_PEM.replace(/\n/gu, "\\n"),
    CHANGEIMPACT_GITHUB_FAIL_ON: "critical",
  });
  const app = buildApp({
    store,
    config,
    audit: () => undefined,
    githubFetchFn: fakeGitHubFetch as unknown as typeof fetch,
  });
  await app.ready();
  return app;
}

function dispatcherOf(app: Awaited<ReturnType<typeof makeApp>>): GitHubDispatcher {
  return (
    app as unknown as { githubDispatcher: GitHubDispatcher }
  ).githubDispatcher;
}

async function waitFor(
  label: string,
  predicate: () => Promise<boolean>,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

beforeEach(async () => {
  deliveryCounter = 0;
  fake.checks = [];
  fake.comments = [];
  fake.nextCheckId = 9001;
  fake.nextCommentId = 5001;
  fake.tokenCalls = 0;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-ghpr-"));
  repoDir = path.join(dir, "mirror");
  await fs.mkdir(repoDir, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile("src/util.ts", "export function util(): number {\n  return 1;\n}\n");
  await writeFile("src/service.ts", 'import { util } from "./util.js";\n\nexport function service(): number {\n  return util();\n}\n');
  await writeFile("src/main.ts", 'import { service } from "./service.js";\n\nexport const value = service();\n');
  git("add", "-A");
  git("commit", "-qm", "base");
  baseSha = git("rev-parse", "HEAD");
  await writeFile("src/util.ts", "export function util(): number {\n  return 2;\n}\n");
  git("add", "-A");
  git("commit", "-qm", "util body");
  headSha = git("rev-parse", "HEAD");
  fake.headSha = headSha;

  store = new FileServerStore(path.join(dir, "data"));
  workspaceId = (await store.init()).workspaceId;
  const registered = await store.registerRepository({
    workspaceId,
    canonicalPath: repoDir,
    canonicalKey: repoDir,
    gitRepositoryId: "b".repeat(64),
    displayName: "mirror",
  });
  apiRepositoryId = registered.record.id;
  await store.putGitHubBinding({
    workspaceId,
    githubRepositoryId: REPO_ID,
    apiRepositoryId,
  });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("PR analysis orchestration (P7-3)", () => {
  it("analyzes a signed delivery end-to-end and dedupes redelivery", { timeout: 180_000 }, async () => {
    const app = await makeApp();
    const dispatcher = dispatcherOf(app);
    const deliveryId = nextDeliveryId();
    const accepted = await deliver(
      app,
      prBody({ action: "opened", draft: false, head: headSha, base: baseSha }),
      deliveryId,
    );
    expect(accepted.status).toBe(202);
    dispatcher.start();
    await waitFor("delivery completed", async () => {
      const record = await store.getGitHubDelivery(deliveryId);
      return record?.state === "completed";
    });
    const record = await store.getGitHubDelivery(deliveryId);
    expect(record?.outcome).toMatchObject({ kind: "completed", conclusion: "success" });
    await waitFor("delivery published", async () => {
      const r = await store.getGitHubDelivery(deliveryId);
      return r?.publishedAt !== null && r?.publishedAt !== undefined;
    });
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toContain(
      "<!-- changeimpact:pr:111:12 -->",
    );
    expect(fake.checks[0]?.status).toBe("completed");
    expect(fake.checks[0]?.conclusion).toBe("success");
    expect(record?.checkRunId).toBe(9001);
    expect(record?.semanticKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(record?.runId).not.toBeNull();
    const run = await store.getRun(workspaceId, record?.runId as string);
    expect(run?.status).toBe("completed");
    expect(fake.checks).toHaveLength(1);
    expect(fake.checks[0]?.external_id).toBe(record?.semanticKey);
    expect(fake.tokenCalls).toBeGreaterThanOrEqual(1);

    // Redelivery: deduped, still one run / one check.
    const again = await deliver(
      app,
      prBody({ action: "opened", draft: false, head: headSha, base: baseSha }),
      deliveryId,
    );
    expect(again.body).toMatchObject({ deduplicated: true });
    await dispatcher.tick();
    expect(await store.listRunIndex(workspaceId)).toHaveLength(1);
    expect(fake.checks).toHaveLength(1);

    // New head: a second run + a second check (new external_id).
    await writeFile("src/util.ts", "export function util(): number {\n  return 3;\n}\n");
    git("add", "-A");
    git("commit", "-qm", "util body 3");
    const head3 = git("rev-parse", "HEAD");
    fake.headSha = head3;
    const delivery2 = nextDeliveryId();
    await deliver(
      app,
      prBody({ action: "synchronize", draft: false, head: head3, base: baseSha }),
      delivery2,
    );
    await waitFor("second delivery completed", async () => {
      const r2 = await store.getGitHubDelivery(delivery2);
      return r2?.state === "completed";
    });
    expect(await store.listRunIndex(workspaceId)).toHaveLength(2);
    expect(fake.checks).toHaveLength(2);
    await waitFor("second delivery published", async () => {
      const r2 = await store.getGitHubDelivery(delivery2);
      return r2?.publishedAt !== null && r2?.publishedAt !== undefined;
    });
    // Same single comment, updated in place for the new head.
    expect(fake.comments).toHaveLength(1);
    expect(fake.checks[1]?.status).toBe("completed");
    await app.close();
  });

  it("holds drafts until ready_for_review", { timeout: 180_000 }, async () => {
    const app = await makeApp();
    const dispatcher = dispatcherOf(app);
    const draftId = nextDeliveryId();
    await deliver(
      app,
      prBody({ action: "opened", draft: true, head: headSha, base: baseSha }),
      draftId,
    );
    dispatcher.start();
    await dispatcher.tick();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await store.getGitHubDelivery(draftId))?.state).toBe("held");
    expect(await store.listRunIndex(workspaceId)).toHaveLength(0);

    const readyId = nextDeliveryId();
    await deliver(
      app,
      prBody({ action: "ready_for_review", draft: false, head: headSha, base: baseSha }),
      readyId,
    );
    await waitFor("ready delivery completed", async () => {
      const r = await store.getGitHubDelivery(readyId);
      return r?.state === "completed";
    });
    expect(await store.listRunIndex(workspaceId)).toHaveLength(1);
    await app.close();
  });

  it("waits for missing mirror commits then finishes unsupported", { timeout: 180_000 }, async () => {
    const app = await makeApp();
    const dispatcher = dispatcherOf(app);
    const missingSha = "e".repeat(40);
    fake.headSha = missingSha;
    const deliveryId = nextDeliveryId();
    await deliver(
      app,
      prBody({ action: "opened", draft: false, head: missingSha, base: baseSha }),
      deliveryId,
    );
    dispatcher.start();
    await waitFor("waiting-for-mirror", async () => {
      const r = await store.getGitHubDelivery(deliveryId);
      return r?.state === "waiting-for-mirror";
    });
    // Exhaust the wait budget directly and backdate updatedAt past the
    // final 14h wait stage, then one tick finalizes it.
    await store.updateGitHubDelivery(deliveryId, { attempts: 5 });
    const deliveriesFile = path.join(dir, "data", "github-deliveries.json");
    const data = JSON.parse(await fs.readFile(deliveriesFile, "utf8")) as {
      records: Array<{ deliveryId: string; updatedAt: string }>;
    };
    for (const record of data.records) {
      if (record.deliveryId === deliveryId) {
        record.updatedAt = new Date(Date.now() - 15 * 3_600_000).toISOString();
      }
    }
    await fs.writeFile(deliveriesFile, JSON.stringify(data), "utf8");
    await dispatcher.tick();
    const record = await store.getGitHubDelivery(deliveryId);
    expect(record?.state).toBe("completed");
    expect(record?.outcome).toEqual({
      kind: "unsupported",
      reason: "mirror-missing-commit",
      conclusion: "neutral",
    });
    await waitFor("unsupported delivery published", async () => {
      const r = await store.getGitHubDelivery(deliveryId);
      return r?.publishedAt !== null && r?.publishedAt !== undefined;
    });
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toContain("mirror-missing-commit");
    expect(fake.checks.some((c) => c.conclusion === "neutral")).toBe(true);
    await app.close();
  });
});
