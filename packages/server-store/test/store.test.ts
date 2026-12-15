import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileServerStore,
  ServerStoreError,
  canonicalKeyFor,
  displayNameForPath,
  resolveServerDataDir,
  withStoreLock,
} from "../src/index.js";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-server-store-"));
});

afterEach(async () => {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
});

describe("resolveServerDataDir", () => {
  it("honors an absolute override and rejects relative ones", () => {
    expect(
      resolveServerDataDir({ CHANGEIMPACT_SERVER_DATA_DIR: "/tmp/srv" }, "linux"),
    ).toBe("/tmp/srv");
    expect(() =>
      resolveServerDataDir({ CHANGEIMPACT_SERVER_DATA_DIR: "relative" }, "linux"),
    ).toThrowError(expect.objectContaining({ code: "STORE_CONFIG" }));
  });
  it("uses APPDATA on win32 (target-platform semantics)", () => {
    expect(
      resolveServerDataDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32"),
    ).toBe(path.win32.join("C:\\Users\\u\\AppData\\Roaming", "changeimpact-server"));
    expect(() => resolveServerDataDir({}, "win32")).toThrowError(
      expect.objectContaining({ code: "STORE_CONFIG" }),
    );
    expect(() =>
      resolveServerDataDir({ APPDATA: "relative" }, "win32"),
    ).toThrowError(expect.objectContaining({ code: "STORE_CONFIG" }));
  });
  it("honors absolute XDG and ignores relative XDG", () => {
    expect(resolveServerDataDir({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(
      path.posix.join("/xdg", "changeimpact-server"),
    );
    expect(
      resolveServerDataDir({ XDG_CONFIG_HOME: "relative", HOME: "/home/u" }, "linux"),
    ).toBe(path.posix.join("/home/u", ".config", "changeimpact-server"));
  });
});

describe("init", () => {
  it("creates workspace/meta/token/repository files wx-style", async () => {
    const store = new FileServerStore(dir);
    const meta = await store.init();
    expect(meta.workspaceId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await store.cursorKey()).toMatch(/^[a-f0-9]{64}$/u);
    // Second instance reads the same workspace (loser-reads-winner).
    const other = new FileServerStore(dir);
    expect((await other.init()).workspaceId).toBe(meta.workspaceId);
    expect(await other.cursorKey()).toBe(await store.cursorKey());
  });

  it("corrupt cursor.key fails init (MEDIUM-3)", async () => {
    const first = new FileServerStore(dir);
    await first.init();
    await fs.writeFile(path.join(dir, "cursor.key"), "xyz\n", "utf8");
    const fresh = new FileServerStore(dir);
    await expect(fresh.init()).rejects.toMatchObject({ code: "STORE_CORRUPT" });
  });

  it("validateReady never recreates deleted files (MEDIUM-4)", async () => {
    const store = new FileServerStore(dir);
    await store.init();
    await store.validateReady();
    await fs.rm(path.join(dir, "tokens.json"));
    await expect(store.validateReady()).rejects.toMatchObject({
      code: "STORE_CORRUPT",
    });
    await expect(fs.stat(path.join(dir, "tokens.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("corrupt tokens file fails init closed", async () => {
    const store = new FileServerStore(dir);
    await store.init();
    await fs.writeFile(path.join(dir, "tokens.json"), "{nope", "utf8");
    const fresh = new FileServerStore(dir);
    await expect(fresh.init()).rejects.toMatchObject({ code: "STORE_CORRUPT" });
  });
});

describe("tokens", () => {
  it("create → verify → revoke lifecycle; raw secret never persisted", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const created = await store.createToken({
      workspaceId,
      scopes: ["repo:read", "report:read"],
      label: "test",
      expiresAt: null,
    });
    expect(created.rawToken).toMatch(/^ci_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);
    const secret = created.rawToken.split(".")[1] ?? "";
    const fileText = await fs.readFile(path.join(dir, "tokens.json"), "utf8");
    expect(fileText).not.toContain(secret);
    expect(fileText).not.toContain(created.rawToken);

    const principal = await store.verifyToken(created.rawToken);
    expect(principal?.scopes).toEqual(["repo:read", "report:read"]);
    expect(await store.verifyToken("bogus")).toBeNull();
    expect(await store.verifyToken(created.rawToken + "x")).toBeNull();

    // Read-through: a second store instance sees the token immediately,
    // and revocation through it is visible to the first instance.
    const other = new FileServerStore(dir);
    await other.init();
    expect(await other.verifyToken(created.rawToken)).not.toBeNull();
    expect(await other.revokeToken(workspaceId, created.record.tokenId)).toBe(true);
    expect(await store.verifyToken(created.rawToken)).toBeNull();
    expect(await other.revokeToken(workspaceId, created.record.tokenId)).toBe(false);
  });

  it("expired tokens do not verify", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const created = await store.createToken({
      workspaceId,
      scopes: ["repo:read"],
      label: null,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(await store.verifyToken(created.rawToken)).toBeNull();
  });

  it("rejects empty/invalid scopes and overlong labels typed", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    await expect(
      store.createToken({
        workspaceId,
        scopes: [],
        label: null,
        expiresAt: null,
      }),
    ).rejects.toBeInstanceOf(ServerStoreError);
    await expect(
      store.createToken({
        workspaceId,
        scopes: ["repo:read"],
        label: "x".repeat(129),
        expiresAt: null,
      }),
    ).rejects.toMatchObject({ code: "STORE_CONFIG" });
  });
});

describe("repositories", () => {
  it("dedupes by canonical key and isolates workspaces", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const first = await store.registerRepository({
      workspaceId,
      canonicalPath: "/work/repo",
      canonicalKey: canonicalKeyFor("/work/repo", "linux"),
      gitRepositoryId: "a".repeat(64),
      displayName: "repo",
    });
    expect(first.created).toBe(true);
    const dup = await store.registerRepository({
      workspaceId,
      canonicalPath: "/work/repo",
      canonicalKey: canonicalKeyFor("/work/repo", "linux"),
      gitRepositoryId: "a".repeat(64),
      displayName: "repo",
    });
    expect(dup.created).toBe(false);
    expect(dup.record.id).toBe(first.record.id);
    expect(await store.getRepository("other-ws", first.record.id)).toBeNull();
    expect(
      (await store.getRepository(workspaceId, first.record.id))?.id,
    ).toBe(first.record.id);
  });

  it("canonicalKey lowercases only on win32", () => {
    expect(canonicalKeyFor("C:\\Repo", "win32")).toBe("c:\\repo");
    expect(canonicalKeyFor("/Work/Repo", "linux")).toBe("/Work/Repo");
  });

  it("displayName sanitizes and falls back", () => {
    expect(displayNameForPath("/work/my-repo", "linux")).toBe("my-repo");
    expect(displayNameForPath("C:\\bad\u0001name", "win32")).toBe("badname");
    expect(displayNameForPath("/", "linux")).toBe("repository");
  });
});

describe("runs", () => {
  const runInput = (overrides: Record<string, unknown> = {}) => ({
    workspaceId: "ws-test",
    apiRepositoryId: "11111111-1111-4111-8111-111111111111",
    gitRepositoryId: "a".repeat(64),
    base: "base-sha",
    head: "head-sha",
    worktree: false,
    comparison: "direct" as const,
    includeUntracked: false,
    requestHash: "b".repeat(64),
    idempotencyKeyHash: "c".repeat(64),
    ...overrides,
  });

  it("idempotent create dedupes concurrent duplicates and conflicts on hash mismatch", async () => {
    const store = new FileServerStore(dir);
    await store.init();
    const [first, second] = await Promise.all([
      store.createRunIdempotent(runInput()),
      store.createRunIdempotent(runInput()),
    ]);
    expect(first.record.id).toBe(second.record.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    await expect(
      store.createRunIdempotent(runInput({ requestHash: "d".repeat(64) })),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("enforces the run state machine", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const { record } = await store.createRunIdempotent(
      runInput({ workspaceId }),
    );
    await expect(
      store.transitionRun(workspaceId, record.id, "completed"),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
    const running = await store.transitionRun(workspaceId, record.id, "running", {
      startedAt: new Date().toISOString(),
    });
    expect(running.status).toBe("running");
    const completed = await store.transitionRun(
      workspaceId,
      record.id,
      "completed",
      { completedAt: new Date().toISOString(), analysisId: "e".repeat(64) },
    );
    expect(completed.status).toBe("completed");
    await expect(
      store.transitionRun(workspaceId, record.id, "running"),
    ).rejects.toMatchObject({ code: "STORE_CONFLICT" });
  });

  it("appendEvent persists monotonic seq with bounded retention", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const { record } = await store.createRunIdempotent(
      runInput({ workspaceId }),
    );
    // Seed 500 retained events directly (505 locked appends with fsync
    // each exceed test timeouts under load); retention logic is what is
    // under test, exercised by the appends below.
    const seeded = {
      ...record,
      nextEventSeq: 501,
      events: Array.from({ length: 500 }, (_unused, index) => ({
        seq: index + 1,
        runId: record.id,
        type: "progress" as const,
        timestamp: new Date().toISOString(),
        code: `c${index}`,
      })),
    };
    await fs.writeFile(
      path.join(dir, "runs", `${record.id}.json`),
      JSON.stringify(seeded),
      "utf8",
    );
    for (let i = 0; i < 5; i += 1) {
      await store.appendEvent(workspaceId, record.id, {
        type: "progress",
        code: `new${i}`,
      });
    }
    const loaded = await store.getRun(workspaceId, record.id);
    expect(loaded?.events).toHaveLength(500);
    expect(loaded?.events[0]?.seq).toBe(6);
    expect(loaded?.nextEventSeq).toBe(506);
  });

  it("reports round-trip with size cap", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const { record } = await store.createRunIdempotent(
      runInput({ workspaceId }),
    );
    await store.saveReports(record.id, "{\"a\":1}", "{\"b\":2}");
    expect(await store.loadReportText(record.id, "impact")).toBe("{\"a\":1}");
    expect(await store.loadReportText(record.id, "change")).toBe("{\"b\":2}");
    await expect(
      store.saveReports(record.id, "x".repeat(64 * 1024 * 1024 + 1), "{}"),
    ).rejects.toMatchObject({ code: "STORE_TOO_LARGE" });
  });

  it("recovery marks queued/running interrupted and skips corrupt records", async () => {
    const store = new FileServerStore(dir);
    const { workspaceId } = await store.init();
    const queued = await store.createRunIdempotent(runInput({ workspaceId }));
    const runningInput = runInput({
      workspaceId,
      idempotencyKeyHash: "d".repeat(64),
    });
    const running = await store.createRunIdempotent(runningInput);
    await store.transitionRun(workspaceId, running.record.id, "running");
    const result = await store.recoverInterruptedRuns(workspaceId);
    expect(result.recovered).toBe(2);
    for (const id of [queued.record.id, running.record.id]) {
      const loaded = await store.getRun(workspaceId, id);
      expect(loaded?.status).toBe("failed");
      expect(loaded?.errorCode).toBe("interrupted");
      expect(loaded?.events.at(-1)?.code).toBe("interrupted");
    }
  });
});

describe("store lock", () => {
  it("steals an aged lock and times out on a fresh foreign lock", async () => {
    const lockPath = path.join(dir, "store.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "foreign",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await expect(
      withStoreLock(dir, async () => 1, 250),
    ).rejects.toMatchObject({ code: "STORE_LOCK_TIMEOUT" });
    const past = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, past, past);
    await expect(withStoreLock(dir, async () => 42, 250)).resolves.toBe(42);
  });

  it("live pid with aged createdAt but fresh mtime is never stolen (D1)", async () => {
    const lockPath = path.join(dir, "store.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "long-holder",
        createdAt: new Date(Date.now() - 600_000).toISOString(),
      }),
      "utf8",
    );
    await expect(
      withStoreLock(dir, async () => 1, 250),
    ).rejects.toMatchObject({ code: "STORE_LOCK_TIMEOUT" });
  });
});
