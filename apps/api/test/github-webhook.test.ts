import { generateKeyPairSync, createHmac } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let store: FileServerStore;
let adminToken: string;
let readerToken: string;
let workspaceId: string;
let apiRepositoryId: string;
let auditLines: string[] = [];

const SECRET = "whsec-test-secret";
const DELIVERY = "123e4567-e89b-42d3-a456-426614174000";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

function sign(body: string): string {
  return `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}`;
}

function prBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: "opened",
    pull_request: {
      number: 12,
      draft: false,
      head: { sha: SHA_B, repo: { id: 555, full_name: "fork/repo" } },
      base: { sha: SHA_A, repo: { id: 111, full_name: "owner/repo" } },
    },
    repository: { id: 111, full_name: "owner/repo" },
    installation: { id: 77 },
    ...overrides,
  });
}

async function makeApp(githubEnabled: boolean) {
  const config = loadApiConfig({
    CHANGEIMPACT_SERVER_DATA_DIR: dir,
    ...(githubEnabled
      ? {
          CHANGEIMPACT_GITHUB_WEBHOOK_SECRET: SECRET,
          CHANGEIMPACT_GITHUB_APP_ID: "99",
          CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY_PEM.replace(/\n/gu, "\\n"),
        }
      : {}),
  });
  const app = buildApp({
    store,
    config,
    audit: (event) => auditLines.push(JSON.stringify(event)),
  });
  await app.ready();
  return app;
}

function webhookRequest(
  body: string,
  overrides: {
    signature?: string | null;
    delivery?: string | null;
    event?: string | null;
  } = {},
): { method: "POST"; url: string; headers: Record<string, string>; payload: string } {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const signature = overrides.signature === undefined ? sign(body) : overrides.signature;
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  const delivery = overrides.delivery === undefined ? DELIVERY : overrides.delivery;
  if (delivery !== null) headers["x-github-delivery"] = delivery;
  const event = overrides.event === undefined ? "pull_request" : overrides.event;
  if (event !== null) headers["x-github-event"] = event;
  return { method: "POST", url: "/v1/github/webhook", headers, payload: body };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-ghwh-"));
  const repoDir = path.join(dir, "repo");
  await fs.mkdir(repoDir, { recursive: true });
  store = new FileServerStore(dir);
  const meta = await store.init();
  workspaceId = meta.workspaceId;
  adminToken = (
    await store.createToken({
      workspaceId,
      scopes: ["admin", "repo:read"],
      label: "admin",
      expiresAt: null,
    })
  ).rawToken;
  readerToken = (
    await store.createToken({
      workspaceId,
      scopes: ["repo:read"],
      label: "reader",
      expiresAt: null,
    })
  ).rawToken;
  const registered = await store.registerRepository({
    workspaceId,
    canonicalPath: repoDir,
    canonicalKey: repoDir,
    gitRepositoryId: "b".repeat(64),
    displayName: "repo",
  });
  apiRepositoryId = registered.record.id;
  auditLines = [];
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("webhook route gating", () => {
  it("is absent (404) when GitHub mode is not configured", async () => {
    const app = await makeApp(false);
    const res = await app.inject(webhookRequest(prBody()));
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("fails boot config when secret is set without App credentials", () => {
    expect(() =>
      loadApiConfig({
        CHANGEIMPACT_SERVER_DATA_DIR: dir,
        CHANGEIMPACT_GITHUB_WEBHOOK_SECRET: SECRET,
      }),
    ).toThrowError(expect.objectContaining({ name: "ApiConfigError" }));
  });
});

describe("webhook verification and inbox", () => {
  it("accepts a valid signed delivery once and dedupes redelivery", async () => {
    const app = await makeApp(true);
    const first = await app.inject(webhookRequest(prBody()));
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ accepted: true, deduplicated: false });
    const record = await store.getGitHubDelivery(DELIVERY);
    expect(record?.state).toBe("queued");
    expect(record?.headSha).toBe(SHA_B);
    expect(record?.installationId).toBe(77);

    const second = await app.inject(webhookRequest(prBody()));
    expect(second.statusCode).toBe(202);
    expect(second.json()).toEqual({ accepted: true, deduplicated: true });
    expect(await store.listGitHubDeliveries()).toHaveLength(1);
    await app.close();
  });

  it("holds draft PRs in held state", async () => {
    const app = await makeApp(true);
    const body = prBody({
      pull_request: {
        number: 12,
        draft: true,
        head: { sha: SHA_B, repo: { id: 555, full_name: "fork/repo" } },
        base: { sha: SHA_A, repo: { id: 111, full_name: "owner/repo" } },
      },
    });
    const res = await app.inject(webhookRequest(body));
    expect(res.statusCode).toBe(202);
    expect((await store.getGitHubDelivery(DELIVERY))?.state).toBe("held");
    await app.close();
  });

  it("rejects bad signatures, missing headers, and malformed signed JSON", async () => {
    const app = await makeApp(true);
    const body = prBody();
    const badSig = await app.inject(
      webhookRequest(body, { signature: `sha256=${"0".repeat(64)}` }),
    );
    expect(badSig.statusCode).toBe(401);

    const noDelivery = await app.inject(webhookRequest(body, { delivery: null }));
    expect(noDelivery.statusCode).toBe(400);

    const badDelivery = await app.inject(
      webhookRequest(body, { delivery: "not-a-uuid" }),
    );
    expect(badDelivery.statusCode).toBe(400);

    const malformed = "{not json";
    const badJson = await app.inject(webhookRequest(malformed));
    expect(badJson.statusCode).toBe(400);

    expect(await store.getGitHubDelivery(DELIVERY)).toBeNull();
    await app.close();
  });

  it("supersedes a held draft record when the PR is closed", async () => {
    const app = await makeApp(true);
    const draftBody = prBody({
      pull_request: {
        number: 12,
        draft: true,
        head: { sha: SHA_B, repo: { id: 555, full_name: "fork/repo" } },
        base: { sha: SHA_A, repo: { id: 111, full_name: "owner/repo" } },
      },
    });
    const opened = await app.inject(webhookRequest(draftBody));
    expect(opened.statusCode).toBe(202);
    expect((await store.getGitHubDelivery(DELIVERY))?.state).toBe("held");
    const closed = await app.inject(
      webhookRequest(prBody({ action: "closed" }), {
        delivery: "223e4567-e89b-42d3-a456-426614174000",
      }),
    );
    expect(closed.statusCode).toBe(202);
    expect(closed.json()).toMatchObject({ ignored: true, closed: true });
    expect((await store.getGitHubDelivery(DELIVERY))?.state).toBe("superseded");
    await app.close();
  });

  it("acknowledges and ignores non-actionable events without recording", async () => {
    const app = await makeApp(true);
    const push = await app.inject(
      webhookRequest(JSON.stringify({ ref: "refs/heads/main" }), { event: "push" }),
    );
    expect(push.statusCode).toBe(202);
    expect(push.json()).toEqual({ ignored: true });
    const closed = await app.inject(webhookRequest(prBody({ action: "closed" })));
    expect(closed.statusCode).toBe(202);
    expect(closed.json()).toMatchObject({ ignored: true, closed: true });
    expect(await store.getGitHubDelivery(DELIVERY)).toBeNull();
    await app.close();
  });

  it("rejects non-JSON media types with 415 before verification", async () => {
    const app = await makeApp(true);
    const body = prBody();
    const res = await app.inject({
      method: "POST",
      url: "/v1/github/webhook",
      headers: {
        "content-type": "text/plain",
        "x-hub-signature-256": sign(body),
        "x-github-delivery": DELIVERY,
        "x-github-event": "pull_request",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(415);
    expect(await store.getGitHubDelivery(DELIVERY)).toBeNull();
    await app.close();
  });

  it("caps oversized bodies with 413", async () => {
    const app = await makeApp(true);
    const big = prBody({ padding: "x".repeat(1024 * 1024) });
    const res = await app.inject(webhookRequest(big));
    expect(res.statusCode).toBe(413);
    await app.close();
  });
});

describe("GitHub bindings admin API", () => {
  it("creates, lists, and deletes bindings with scope enforcement", async () => {
    const app = await makeApp(true);
    const forbidden = await app.inject({
      method: "POST",
      url: "/v1/github/bindings",
      headers: { authorization: `Bearer ${readerToken}` },
      payload: { githubRepositoryId: 111, apiRepositoryId },
    });
    expect(forbidden.statusCode).toBe(403);

    const unknownRepo = await app.inject({
      method: "POST",
      url: "/v1/github/bindings",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        githubRepositoryId: 111,
        apiRepositoryId: "123e4567-e89b-42d3-a456-426614174999",
      },
    });
    expect(unknownRepo.statusCode).toBe(404);

    const created = await app.inject({
      method: "POST",
      url: "/v1/github/bindings",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { githubRepositoryId: 111, apiRepositoryId },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      githubRepositoryId: 111,
      apiRepositoryId,
      workspaceId,
    });

    const listed = await app.inject({
      method: "GET",
      url: "/v1/github/bindings",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { bindings: unknown[] }).bindings).toHaveLength(1);

    const deleted = await app.inject({
      method: "DELETE",
      url: "/v1/github/bindings/111",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(deleted.statusCode).toBe(204);
    const again = await app.inject({
      method: "DELETE",
      url: "/v1/github/bindings/111",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(again.statusCode).toBe(404);
    await app.close();
  });
});
