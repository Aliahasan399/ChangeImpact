import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileServerStore } from "../src/index.js";

let dir: string;
let store: FileServerStore;
let workspaceId: string;
let repositoryId: string;

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-claims-"));
  store = new FileServerStore(dir);
  workspaceId = (await store.init()).workspaceId;
  const registered = await store.registerRepository({
    workspaceId,
    canonicalPath: "/repos/demo",
    canonicalKey: "demo-key",
    gitRepositoryId: sha("git-repo"),
    displayName: "demo",
  });
  repositoryId = registered.record.id;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function createRun(tag: string) {
  const created = await store.createRunIdempotent({
    workspaceId,
    apiRepositoryId: repositoryId,
    gitRepositoryId: sha("git-repo"),
    base: "a".repeat(40),
    head: "b".repeat(40),
    worktree: false,
    comparison: "merge-base",
    includeUntracked: false,
    requestHash: sha(`req-${tag}`),
    idempotencyKeyHash: sha(`idem-${tag}`),
  });
  return created.record;
}

describe("listRunsPage (ADR-035 A15/A16)", () => {
  it("walks newest-first with a keyset cursor and applies filters", async () => {
    const a = await createRun("a");
    const b = await createRun("b");
    const c = await createRun("c");
    const expected = [a, b, c].sort((x, y) =>
      x.createdAt === y.createdAt
        ? y.id.localeCompare(x.id)
        : y.createdAt.localeCompare(x.createdAt),
    );
    const page1 = await store.listRunsPage(workspaceId, { limit: 2 });
    expect(page1.runs.map((r) => r.id)).toEqual(
      expected.slice(0, 2).map((r) => r.id),
    );
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await store.listRunsPage(workspaceId, {
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.runs.map((r) => r.id)).toEqual(
      expected.slice(2).map((r) => r.id),
    );
    expect(page2.nextCursor).toBeNull();
    expect(page2.corruptRunCount).toBe(0);

    const byRepo = await store.listRunsPage(workspaceId, {
      limit: 10,
      repositoryId,
    });
    expect(byRepo.runs).toHaveLength(3);
    const byStatus = await store.listRunsPage(workspaceId, {
      limit: 10,
      status: "completed",
    });
    expect(byStatus.runs).toEqual([]);
    const otherWorkspace = await store.listRunsPage(randomUUID(), {
      limit: 10,
    });
    expect(otherWorkspace.runs).toEqual([]);
  });

  it("counts and skips corrupt records instead of failing the page", async () => {
    const a = await createRun("ok");
    const bad = await createRun("bad");
    await fs.rm(path.join(dir, "runs", `${bad.id}.json`));
    const page = await store.listRunsPage(workspaceId, { limit: 10 });
    expect(page.runs.map((r) => r.id)).toEqual([a.id]);
    expect(page.corruptRunCount).toBe(1);
  });

  it("breaks createdAt ties by runId desc (ADR-035 A16)", async () => {
    const runs = [
      await createRun("tie-a"),
      await createRun("tie-b"),
      await createRun("tie-c"),
    ];
    const indexPath = path.join(dir, "runs-index.json");
    const index = JSON.parse(
      await fs.readFile(indexPath, "utf8"),
    ) as { entries: Array<{ createdAt: string }> };
    for (const entry of index.entries) {
      entry.createdAt = "2026-01-01T00:00:00.000Z";
    }
    await fs.writeFile(indexPath, JSON.stringify(index), "utf8");
    const page = await store.listRunsPage(workspaceId, { limit: 10 });
    expect(page.runs.map((r) => r.id)).toEqual(
      runs.map((r) => r.id).sort().reverse(),
    );
  });
});

describe("run claims (ADR-035 A2/A6/A16)", () => {
  it("claims once, fences heartbeats, and dead-letters at the attempt cap", async () => {
    const run = await createRun("claim");
    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = await store.claimRun(workspaceId, run.id, "worker-1", lease);
    expect(claimed?.status).toBe("running");
    expect(claimed?.fenceToken).toBe(1);
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.claimedBy).toBe("worker-1");

    // Duplicate claim is a no-op (CAS), and a stale fence cannot renew.
    expect(
      await store.claimRun(workspaceId, run.id, "worker-2", lease),
    ).toBeNull();
    expect(
      await store.heartbeatRun(workspaceId, run.id, "worker-1", 99, lease),
    ).toBe(false);
    expect(
      await store.heartbeatRun(workspaceId, run.id, "worker-1", 1, lease),
    ).toBe(true);

    // Requeue only after expiry; the fence increments past the old claim.
    const now = new Date().toISOString();
    expect(await store.requeueExpiredRun(workspaceId, run.id, now)).toBeNull();
    const expired = new Date(Date.now() + 120_000).toISOString();
    const requeued = await store.requeueExpiredRun(workspaceId, run.id, expired);
    expect(requeued?.status).toBe("queued");
    expect(requeued?.fenceToken).toBe(2);
    expect(requeued?.claimedBy).toBeNull();
    expect(requeued?.startedAt).toBeNull();

    // Two more claim/expiry cycles exhaust the 3-attempt cap.
    for (const attempt of [2, 3]) {
      void attempt;
      const again = await store.claimRun(
        workspaceId,
        run.id,
        "worker-1",
        new Date(Date.now() - 1000).toISOString(),
      );
      expect(again?.status).toBe("running");
      const result = await store.requeueExpiredRun(
        workspaceId,
        run.id,
        new Date().toISOString(),
      );
      if (attempt === 2) {
        expect(result?.status).toBe("queued");
      } else {
        expect(result?.status).toBe("failed");
        expect(result?.errorCode).toBe("dead-letter");
        expect(result?.deadLetterAt).not.toBeNull();
      }
    }
    expect(await store.claimRun(workspaceId, run.id, "worker-1", lease)).toBeNull();
  });

  it("lists retained events after a sequence", async () => {
    const run = await createRun("events");
    await store.appendEvent(workspaceId, run.id, { type: "stage", stage: "one" });
    await store.appendEvent(workspaceId, run.id, { type: "stage", stage: "two" });
    const after = await store.listRunEvents(workspaceId, run.id, 1);
    expect(after.map((e) => e.seq)).toEqual([2]);
    expect(await store.listRunEvents(randomUUID(), run.id, 0)).toEqual([]);
  });
});

describe("cancellation flag + fence checks (ADR-035 A6)", () => {
  it("requestCancellation flags once; stale fences are rejected", async () => {
    const run = await createRun("file-fence");
    expect(await store.requestCancellation(workspaceId, run.id)).toBe(true);
    expect(
      (await store.getRun(workspaceId, run.id))?.cancelRequestedAt,
    ).not.toBeNull();
    expect(await store.requestCancellation(workspaceId, run.id)).toBe(false);

    const claimed = await store.claimRun(
      workspaceId,
      run.id,
      "w1",
      new Date(Date.now() + 60_000).toISOString(),
    );
    const fence = {
      claimedBy: "w1",
      fenceToken: claimed?.fenceToken ?? 0,
    };
    await expect(
      store.appendEvent(workspaceId, run.id, { type: "stage", stage: "s" }, {
        claimedBy: "w1",
        fenceToken: 99,
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    await store.appendEvent(
      workspaceId,
      run.id,
      { type: "stage", stage: "s" },
      fence,
    );
    await store.appendEvent(
      workspaceId,
      run.id,
      { type: "error", code: "events-expired" },
      "system",
    );
  });
});

describe("delivery claims (ADR-035 A2/A16)", () => {
  it("claims processing with fence, gates heartbeat, and requeues on expiry", async () => {
    const deliveryId = randomUUID();
    await store.recordGitHubDelivery({
      deliveryId,
      workspaceId,
      installationId: 42,
      repositoryId: 123,
      pullNumber: 7,
      action: "opened",
      draft: false,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      baseRepositoryId: 123,
      headRepositoryId: null,
    });
    const lease = new Date(Date.now() + 60_000).toISOString();
    const claimed = await store.claimDelivery(deliveryId, "worker-1", lease);
    expect(claimed?.state).toBe("processing");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.fenceToken).toBe(1);
    expect(await store.claimDelivery(deliveryId, "worker-2", lease)).toBeNull();
    expect(await store.heartbeatDelivery(deliveryId, "worker-1", 99, lease)).toBe(false);
    expect(await store.heartbeatDelivery(deliveryId, "worker-1", 1, lease)).toBe(true);

    const beforeExpiry = await store.requeueExpiredDelivery(
      deliveryId,
      new Date().toISOString(),
    );
    expect(beforeExpiry).toBeNull();
    const requeued = await store.requeueExpiredDelivery(
      deliveryId,
      new Date(Date.now() + 120_000).toISOString(),
    );
    expect(requeued?.state).toBe("queued");
    expect(requeued?.fenceToken).toBe(2);
    expect(requeued?.claimedBy).toBeNull();
  });
});
