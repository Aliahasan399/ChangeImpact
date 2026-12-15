import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileServerStore, type NewGitHubDelivery } from "../src/index.js";

let dir: string;
let store: FileServerStore;
let workspaceId: string;

const DELIVERY = "123e4567-e89b-42d3-a456-426614174000";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function delivery(overrides: Partial<NewGitHubDelivery> = {}): NewGitHubDelivery {
  return {
    deliveryId: DELIVERY,
    workspaceId,
    installationId: 77,
    repositoryId: 111,
    pullNumber: 12,
    action: "opened",
    draft: false,
    baseSha: SHA_A,
    headSha: SHA_B,
    baseRepositoryId: 111,
    headRepositoryId: 555,
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-gh-inbox-"));
  store = new FileServerStore(dir);
  workspaceId = (await store.init()).workspaceId;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("GitHub delivery inbox", () => {
  it("records once and dedupes concurrent duplicates", async () => {
    const [a, b] = await Promise.all([
      store.recordGitHubDelivery(delivery()),
      store.recordGitHubDelivery(delivery()),
    ]);
    const deduped = [a.deduplicated, b.deduplicated];
    expect(deduped.filter(Boolean)).toHaveLength(1);
    expect(a.record.deliveryId).toBe(DELIVERY);
    expect(a.record.state).toBe("queued");
    const listed = await store.listGitHubDeliveries();
    expect(listed).toHaveLength(1);
  });

  it("holds drafts and enforces state transitions", async () => {
    const held = await store.recordGitHubDelivery(
      delivery({ deliveryId: "223e4567-e89b-42d3-a456-426614174000", draft: true }),
    );
    expect(held.record.state).toBe("held");
    await expect(
      store.updateGitHubDelivery(held.record.deliveryId, { state: "completed" }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const requeued = await store.updateGitHubDelivery(held.record.deliveryId, {
      state: "queued",
    });
    expect(requeued?.state).toBe("queued");
  });

  it("recovers processing -> queued and prunes old terminal records", async () => {
    const recorded = await store.recordGitHubDelivery(delivery());
    await store.updateGitHubDelivery(DELIVERY, { state: "processing" });
    const other = await store.recordGitHubDelivery(
      delivery({ deliveryId: "323e4567-e89b-42d3-a456-426614174000" }),
    );
    await store.updateGitHubDelivery(other.record.deliveryId, { state: "processing" });
    await store.updateGitHubDelivery(other.record.deliveryId, { state: "completed" });
    // Age the completed record beyond retention by rewriting the file.
    const file = path.join(dir, "github-deliveries.json");
    const data = JSON.parse(await fs.readFile(file, "utf8")) as {
      records: Array<{ deliveryId: string; updatedAt: string }>;
    };
    for (const record of data.records) {
      if (record.deliveryId === other.record.deliveryId) {
        record.updatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    await fs.writeFile(file, JSON.stringify(data), "utf8");

    const fresh = new FileServerStore(dir);
    await fresh.init();
    const result = await fresh.recoverGitHubDeliveries();
    expect(result.recovered).toBe(1);
    expect(result.pruned).toBe(1);
    const recovered = await fresh.getGitHubDelivery(DELIVERY);
    expect(recovered?.state).toBe("queued");
    // Attempts increment at claim time (dispatcher), not recovery.
    expect(recovered?.attempts).toBe(0);
    expect(recorded.record.deliveryId).toBe(DELIVERY);
  });
});

describe("deliveries file size ceiling", () => {
  it("reads a deliveries file larger than the 1 MiB metadata cap", async () => {
    // Synthesize >1 MiB of schema-valid records directly (record #1 is the
    // one we then read back through the capped reader).
    const records = [];
    for (let i = 0; i < 2200; i += 1) {
      records.push({
        deliveryId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        workspaceId,
        installationId: 77,
        repositoryId: 111,
        pullNumber: 12,
        action: "opened",
        draft: false,
        baseSha: SHA_A,
        headSha: SHA_B,
        baseRepositoryId: 111,
        headRepositoryId: 555,
        state: "queued",
        attempts: 0,
        lastErrorCode: null,
        runId: null,
        semanticKey: null,
        effectiveConfig: null,
        receivedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
    }
    const file = path.join(dir, "github-deliveries.json");
    const text = JSON.stringify({ version: 1, records });
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(1024 * 1024);
    await fs.writeFile(file, text, "utf8");
    const found = await store.getGitHubDelivery(records[0]?.deliveryId as string);
    expect(found?.pullNumber).toBe(12);
    await expect(store.validateReady()).resolves.toBeUndefined();
    // Fresh-instance init must also survive the >1MiB file (boot path).
    const fresh = new FileServerStore(dir);
    await expect(fresh.init()).resolves.toBeDefined();
    expect((await fresh.getGitHubDelivery(records[0]?.deliveryId as string))?.pullNumber).toBe(12);
  });

  it("persists a sole exhausted processing record as failed", async () => {
    const recorded = await store.recordGitHubDelivery(delivery());
    await store.updateGitHubDelivery(recorded.record.deliveryId, {
      state: "processing",
      attempts: 5,
    });
    const result = await store.recoverGitHubDeliveries();
    expect(result).toEqual({ recovered: 0, pruned: 0, exhausted: 1 });
    const after = await store.getGitHubDelivery(recorded.record.deliveryId);
    expect(after?.state).toBe("failed");
    expect(after?.lastErrorCode).toBe("interrupted-exhausted");
  });
});

describe("unpublished sweep", () => {
  it("includes failed deliveries with an outcome and excludes exhausted ones", async () => {
    const recorded = await store.recordGitHubDelivery(delivery());
    await store.updateGitHubDelivery(recorded.record.deliveryId, {
      state: "processing",
    });
    await store.updateGitHubDelivery(recorded.record.deliveryId, {
      state: "failed",
      outcome: { kind: "failed", reason: "E_GIT", conclusion: "failure" },
    });
    const swept = await store.listUnpublishedGitHubDeliveries();
    expect(swept.map((r) => r.deliveryId)).toContain(recorded.record.deliveryId);
    await store.updateGitHubDelivery(recorded.record.deliveryId, {
      publishAttempts: 5,
    });
    expect(await store.listUnpublishedGitHubDeliveries()).toEqual([]);
  });
});

describe("GitHub bindings", () => {
  it("upserts, lists workspace-scoped, and deletes", async () => {
    const apiRepoId = "123e4567-e89b-42d3-a456-426614174000";
    const binding = await store.putGitHubBinding({
      workspaceId,
      githubRepositoryId: 111,
      apiRepositoryId: apiRepoId,
    });
    expect(binding.githubRepositoryId).toBe(111);
    expect(await store.getGitHubBinding(workspaceId, 111)).toEqual(binding);
    expect(await store.getGitHubBinding("other-ws", 111)).toBeNull();
    expect(await store.listGitHubBindings(workspaceId)).toHaveLength(1);
    expect(await store.deleteGitHubBinding(workspaceId, 111)).toBe(true);
    expect(await store.deleteGitHubBinding(workspaceId, 111)).toBe(false);
    expect(await store.listGitHubBindings(workspaceId)).toEqual([]);
  });
});
