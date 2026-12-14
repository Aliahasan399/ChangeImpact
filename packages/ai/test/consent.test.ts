import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AI_CONSENT_POLICY_VERSION,
  checkConsent,
  classifyPolicyVersion,
  consentStorePath,
  grantConsent,
  loadConsentStore,
  resolveConfigDir,
  revokeConsent,
  type ConsentIntent,
  type ConsentStore,
} from "../src/index.js";

const REPO_ID = "a".repeat(64);
const OTHER_ID = "b".repeat(64);

function intent(overrides: Partial<ConsentIntent> = {}): ConsentIntent {
  return {
    repositoryId: REPO_ID,
    providerKind: "local",
    providerId: "openai-compatible:local",
    endpointIdentity: "http://127.0.0.1:11434",
    modelId: "test-model",
    promptVersion: "explain-finding@1.0.0",
    maxPayloadBytes: 16384,
    retentionAcknowledged: true,
    ...overrides,
  };
}

function expectation(overrides: Partial<ConsentIntent> = {}) {
  const base = intent(overrides);
  return {
    repositoryId: base.repositoryId,
    providerKind: base.providerKind,
    providerId: base.providerId,
    endpointIdentity: base.endpointIdentity,
    modelId: base.modelId,
    promptVersion: base.promptVersion,
    maxPayloadBytes: base.maxPayloadBytes,
  };
}

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-ai-consent-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function rewriteStore(mutate: (store: ConsentStore) => void): Promise<void> {
  const store = await loadConsentStore(dir);
  mutate(store);
  await fs.writeFile(consentStorePath(dir), JSON.stringify(store), "utf8");
}

describe("resolveConfigDir (R-K)", () => {
  it("honors an absolute CHANGEIMPACT_CONFIG_DIR override", () => {
    expect(
      resolveConfigDir({ CHANGEIMPACT_CONFIG_DIR: "/tmp/cfg-test" }, "linux"),
    ).toBe("/tmp/cfg-test");
  });
  it("rejects a relative override", () => {
    expect(() =>
      resolveConfigDir({ CHANGEIMPACT_CONFIG_DIR: "relative/cfg" }, "linux"),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("uses APPDATA on win32 and fails closed when unset", () => {
    // Impl uses the target platform's path module (path.win32 here), so
    // the expectation must too — host path.join differs on POSIX CI.
    expect(resolveConfigDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32")).toBe(
      path.win32.join("C:\\Users\\u\\AppData\\Roaming", "changeimpact"),
    );
    expect(() => resolveConfigDir({}, "win32")).toThrowError(
      expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }),
    );
  });
  it("honors absolute XDG_CONFIG_HOME and ignores relative values", () => {
    expect(resolveConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(
      path.posix.join("/xdg", "changeimpact"),
    );
    expect(
      resolveConfigDir({ XDG_CONFIG_HOME: "relative", HOME: "/home/u" }, "linux"),
    ).toBe(path.posix.join("/home/u", ".config", "changeimpact"));
  });
});

describe("grant / validate / revoke lifecycle", () => {
  it("records consent outside any repo and validates it back", async () => {
    const record = await grantConsent(dir, intent());
    expect(record.policyVersion).toBe(AI_CONSENT_POLICY_VERSION);
    expect(record.allowSnippets).toBe(false);
    expect(record.revokedAt).toBeNull();
    const fileText = await fs.readFile(consentStorePath(dir), "utf8");
    expect(fileText).not.toContain("sk-");
    const checked = await checkConsent(dir, expectation());
    expect(checked.repositoryId).toBe(REPO_ID);
    // Atomic write leaves no temp files behind.
    const entries = await fs.readdir(dir);
    expect(entries.some((entry) => entry.includes(".tmp"))).toBe(false);
  });

  it("temp sweep touches only consent-store temp files (blocker regression)", async () => {
    const precious = path.join(dir, "precious.tmp");
    const orphan = path.join(dir, "ai-consent.json.123.orphan.tmp");
    await fs.writeFile(precious, "user data", "utf8");
    await fs.writeFile(orphan, "stale", "utf8");
    const past = new Date(Date.now() - 120_000);
    await fs.utimes(precious, past, past);
    await fs.utimes(orphan, past, past);
    await grantConsent(dir, intent());
    expect(await fs.readFile(precious, "utf8")).toBe("user data");
    await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails closed with typed reasons for every mismatch", async () => {
    await grantConsent(dir, intent());
    await expect(
      checkConsent(dir, expectation({ repositoryId: OTHER_ID })),
    ).rejects.toMatchObject({ code: "E_AI_CONSENT_REQUIRED", details: { reason: "missing" } });
    await expect(
      checkConsent(dir, expectation({ modelId: "other" })),
    ).rejects.toMatchObject({ details: { reason: "model" } });
    await expect(
      checkConsent(dir, expectation({ maxPayloadBytes: 8192 })),
    ).rejects.toMatchObject({ details: { reason: "payload-budget" } });
    await expect(
      checkConsent(dir, expectation({ endpointIdentity: "http://127.0.0.1:9999" })),
    ).rejects.toMatchObject({ details: { reason: "endpoint" } });
    await expect(
      checkConsent(dir, expectation({ promptVersion: "explain-finding@9.9.9" })),
    ).rejects.toMatchObject({ details: { reason: "prompt-version" } });
    await expect(
      checkConsent(dir, expectation({ providerKind: "remote", providerId: "openai-compatible:remote" })),
    ).rejects.toMatchObject({ details: { reason: "provider-kind" } });
  });

  it("revocation takes effect immediately and is idempotent", async () => {
    await grantConsent(dir, intent());
    const first = await revokeConsent(dir, REPO_ID);
    expect(first.revoked).toBe(true);
    await expect(checkConsent(dir, expectation())).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "revoked" },
    });
    const second = await revokeConsent(dir, REPO_ID);
    expect(second.revoked).toBe(false);
    const unknown = await revokeConsent(dir, OTHER_ID);
    expect(unknown.revoked).toBe(false);
  });

  it("a stale grant cannot resurrect a mid-flight revocation (R-E)", async () => {
    const startedAt = new Date(Date.now() - 60_000);
    await grantConsent(dir, intent());
    await revokeConsent(dir, REPO_ID);
    await expect(
      grantConsent(dir, intent(), { startedAt }),
    ).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "revoked-during-grant" },
    });
    // A fresh explicit grant (started after revocation) succeeds.
    await grantConsent(dir, intent());
    await expect(checkConsent(dir, expectation())).resolves.toBeDefined();
  });

  it("policy classification: stale vs unverifiable vs retention", async () => {
    await grantConsent(dir, intent());
    await rewriteStore((store) => {
      const record = store.records[0];
      if (record !== undefined) record.policyVersion = "ai-policy/0.9";
    });
    await expect(checkConsent(dir, expectation())).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "stale-policy" },
    });
    await rewriteStore((store) => {
      const record = store.records[0];
      if (record !== undefined) record.policyVersion = "ai-policy/9.0";
    });
    await expect(checkConsent(dir, expectation())).rejects.toMatchObject({
      code: "E_AI_POLICY_UNVERIFIED",
    });
    await rewriteStore((store) => {
      const record = store.records[0];
      if (record !== undefined) {
        record.policyVersion = AI_CONSENT_POLICY_VERSION;
        record.retentionAcknowledged = false;
      }
    });
    await expect(checkConsent(dir, expectation())).rejects.toMatchObject({
      code: "E_AI_POLICY_UNVERIFIED",
      details: { reason: "retention-unacknowledged" },
    });
    expect(classifyPolicyVersion("garbage")).toBe("unverifiable");
    expect(classifyPolicyVersion(AI_CONSENT_POLICY_VERSION)).toBe("current");
  });

  it("grant without retention acknowledgement fails policy-unverified", async () => {
    await expect(
      grantConsent(dir, intent({ retentionAcknowledged: false })),
    ).rejects.toMatchObject({ code: "E_AI_POLICY_UNVERIFIED" });
  });
});

describe("corrupt store fail-closed behavior (R-E)", () => {
  it("garbage file: load/grant fail closed, revoke resets", async () => {
    await fs.writeFile(consentStorePath(dir), "{not json", "utf8");
    await expect(loadConsentStore(dir)).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "corrupt-store" },
    });
    await expect(grantConsent(dir, intent())).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
    });
    const result = await revokeConsent(dir, REPO_ID);
    expect(result.resetCorruptStore).toBe(true);
    const store = await loadConsentStore(dir);
    expect(store.records).toEqual([]);
  });

  it("duplicate repository records are corrupt", async () => {
    await grantConsent(dir, intent());
    const store = await loadConsentStore(dir);
    const record = store.records[0];
    if (record === undefined) throw new Error("expected record");
    await fs.writeFile(
      consentStorePath(dir),
      JSON.stringify({ version: 1, records: [record, record] }),
      "utf8",
    );
    await expect(loadConsentStore(dir)).rejects.toMatchObject({
      details: { reason: "corrupt-store" },
    });
  });

  it("calendar-invalid timestamps are corrupt (MEDIUM-1)", async () => {
    await grantConsent(dir, intent());
    const file = consentStorePath(dir);
    for (const bad of [
      "2026-99-99T99:99:99Z",
      "2026-02-30T00:00:00Z",
      "2026-01-01T00:00:00+99:99",
      "2026-01-01T25:00:00Z",
    ]) {
      const store = JSON.parse(await fs.readFile(file, "utf8")) as ConsentStore;
      const record = store.records[0];
      if (record === undefined) throw new Error("expected record");
      record.grantedAt = bad;
      await fs.writeFile(file, JSON.stringify(store), "utf8");
      await expect(loadConsentStore(dir), bad).rejects.toMatchObject({
        details: { reason: "corrupt-store" },
      });
    }
  });

  it("oversized identity fields fail typed config, never raw ZodError (MEDIUM-2)", async () => {
    const error = await grantConsent(
      dir,
      intent({ modelId: "x".repeat(201) }),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: unknown }).code).toBe("E_AI_PROVIDER_CONFIG");
    expect((error as Error).name).not.toBe("ZodError");
  });

  it("oversized store file is corrupt", async () => {
    await fs.writeFile(
      consentStorePath(dir),
      "x".repeat(1024 * 1024 + 1),
      "utf8",
    );
    await expect(loadConsentStore(dir)).rejects.toMatchObject({
      details: { reason: "corrupt-store" },
    });
  });
});

describe("locking (R-E)", () => {
  it("steals a stale lock (aged, own pid) and proceeds", async () => {
    const lockPath = path.join(dir, "ai-consent.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "stale-token",
        createdAt: new Date(Date.now() - 120_000).toISOString(),
      }),
      "utf8",
    );
    await grantConsent(dir, intent());
    await expect(checkConsent(dir, expectation())).resolves.toBeDefined();
  });

  it("steals a lock held by a dead pid even when fresh (MEDIUM-3)", async () => {
    const lockPath = path.join(dir, "ai-consent.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: 99999999,
        token: "dead-token",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await grantConsent(dir, intent());
    await expect(checkConsent(dir, expectation())).resolves.toBeDefined();
  });

  it("garbage-date lock falls back to mtime staleness (MEDIUM-3)", async () => {
    const lockPath = path.join(dir, "ai-consent.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "x", createdAt: "garbage" }),
      "utf8",
    );
    // Fresh mtime: cannot steal (bounded by the retry budget).
    await expect(
      grantConsent(dir, intent(), { timeoutMs: 250 }),
    ).rejects.toMatchObject({ details: { reason: "lock-timeout" } });
    // Aged mtime: stealable.
    const past = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, past, past);
    await grantConsent(dir, intent(), { timeoutMs: 250 });
    await expect(checkConsent(dir, expectation())).resolves.toBeDefined();
  });

  it("fails closed on a fresh foreign lock after the budget", async () => {
    const lockPath = path.join(dir, "ai-consent.lock");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: "foreign-token",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await expect(
      grantConsent(dir, intent(), { timeoutMs: 250 }),
    ).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "lock-timeout" },
    });
    // The foreign lock we did not steal must still be there untouched.
    const lockText = await fs.readFile(lockPath, "utf8");
    expect(lockText).toContain("foreign-token");
  });
});
