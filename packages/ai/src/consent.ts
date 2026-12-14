import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { aiError } from "./errors.js";
import type { ProviderKind } from "./endpoint.js";

/** Current consent policy version (ADR-032 item 5). Bump invalidates records. */
export const AI_CONSENT_POLICY_VERSION = "ai-policy/1.0";

/** Prompt the consent binds to; the P5-4 registry owns the full record. */
export const EXPLAIN_PROMPT_VERSION = "explain-finding@1.0.0";

export const AI_DATA_CATEGORIES = [
  "finding",
  "evidence",
  "risk",
  "test-recommendations",
  "test-gaps",
  "coverage-observation",
  "gaps",
] as const;
export type AiDataCategory = (typeof AI_DATA_CATEGORIES)[number];

export const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024;
export const HARD_MAX_PAYLOAD_BYTES = 64 * 1024;

const MAX_STORE_BYTES = 1024 * 1024;
const MAX_RECORDS = 1000;
const HEX64 = /^[a-f0-9]{64}$/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;

function timestampString(): z.ZodString {
  return z
    .string()
    .max(40)
    .regex(ISO_TIMESTAMP, "expected ISO-8601 timestamp");
}

export const ConsentRecordSchema = z.strictObject({
  repositoryId: z.string().regex(HEX64),
  policyVersion: z.string().min(1).max(64),
  providerKind: z.enum(["remote", "local"]),
  providerId: z.string().min(1).max(128),
  endpointIdentity: z.string().min(1).max(512),
  modelId: z.string().min(1).max(200),
  promptVersion: z.string().min(1).max(64),
  allowSnippets: z.boolean(),
  maxPayloadBytes: z
    .number()
    .int()
    .min(1024)
    .max(HARD_MAX_PAYLOAD_BYTES),
  dataCategories: z.array(z.enum(AI_DATA_CATEGORIES)).max(16),
  retentionAcknowledged: z.boolean(),
  grantedAt: timestampString(),
  revokedAt: z.union([timestampString(), z.null()]),
});

export type ConsentRecord = z.infer<typeof ConsentRecordSchema>;

export const ConsentStoreSchema = z
  .strictObject({
    version: z.literal(1),
    records: z.array(ConsentRecordSchema).max(MAX_RECORDS),
  })
  .superRefine((store, ctx) => {
    const seen = new Set<string>();
    for (const record of store.records) {
      if (seen.has(record.repositoryId)) {
        ctx.addIssue({
          code: "custom",
          message: "duplicate consent record for repository",
        });
      }
      seen.add(record.repositoryId);
    }
  });

export type ConsentStore = z.infer<typeof ConsentStoreSchema>;

export interface ConsentIntent {
  repositoryId: string;
  providerKind: ProviderKind;
  providerId: string;
  endpointIdentity: string;
  modelId: string;
  promptVersion: string;
  maxPayloadBytes: number;
  retentionAcknowledged: boolean;
}

/**
 * Resolve the user config directory holding ai-consent.json (R-K):
 * CHANGEIMPACT_CONFIG_DIR (absolute only), else %APPDATA%\changeimpact
 * (win32), else $XDG_CONFIG_HOME/changeimpact (absolute only; relative
 * XDG values ignored), else ~/.config/changeimpact.
 */
export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const override = env["CHANGEIMPACT_CONFIG_DIR"];
  if (override !== undefined && override.length > 0) {
    if (!path.isAbsolute(override)) {
      throw aiError(
        "E_AI_PROVIDER_CONFIG",
        "CHANGEIMPACT_CONFIG_DIR must be an absolute path.",
      );
    }
    return override;
  }
  if (platform === "win32") {
    const appData = env["APPDATA"];
    if (appData === undefined || appData.length === 0) {
      throw aiError(
        "E_AI_PROVIDER_CONFIG",
        "APPDATA is not set; cannot locate the user config directory.",
      );
    }
    return path.join(appData, "changeimpact");
  }
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg !== undefined && xdg.length > 0 && path.isAbsolute(xdg)) {
    return path.join(xdg, "changeimpact");
  }
  const home = env["HOME"] ?? os.homedir();
  if (home.length === 0) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "HOME is not set; cannot locate the user config directory.",
    );
  }
  return path.join(home, ".config", "changeimpact");
}

export function consentStorePath(dir: string): string {
  return path.join(dir, "ai-consent.json");
}

function emptyStore(): ConsentStore {
  return { version: 1, records: [] };
}

function corruptStoreError(): Error {
  return aiError(
    "E_AI_CONSENT_REQUIRED",
    "Stored AI consent is invalid; refusing to proceed.",
    { reason: "corrupt-store" },
  );
}

/** Strict load: missing file = empty store; anything malformed fails closed. */
export async function loadConsentStore(dir: string): Promise<ConsentStore> {
  const file = consentStorePath(dir);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return emptyStore();
    }
    throw corruptStoreError();
  }
  if (bytes.length > MAX_STORE_BYTES) {
    throw corruptStoreError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw corruptStoreError();
  }
  const result = ConsentStoreSchema.safeParse(parsed);
  if (!result.success) {
    throw corruptStoreError();
  }
  return result.data;
}

async function assertPosixModes(dir: string, file: string): Promise<void> {
  if (process.platform === "win32") return;
  const dirMode = (await fs.stat(dir)).mode & 0o777;
  const fileMode = (await fs.stat(file)).mode & 0o777;
  if ((dirMode & 0o077) !== 0 || (fileMode & 0o077) !== 0) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI consent storage permissions could not be restricted to the user.",
    );
  }
}

/**
 * Atomic store write (R-E/R-K): restrictive dir/file modes where supported,
 * unique temp file in the same directory, fsync, rename over the target.
 */
export async function saveConsentStore(
  dir: string,
  store: ConsentStore,
): Promise<void> {
  const checked = ConsentStoreSchema.parse(store);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => undefined);
  }
  const target = consentStorePath(dir);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const body = `${JSON.stringify(checked)}\n`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(temp, "wx", 0o600);
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temp, target);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  if (process.platform !== "win32") {
    await fs.chmod(target, 0o600).catch(() => undefined);
    await assertPosixModes(dir, target);
  }
}

// --- Locking (R-E): {pid, token, createdAt} JSON, wx-create, stale steal ---

interface LockInfo {
  pid: number;
  token: string;
  createdAt: string;
}

const LOCK_FILE = "ai-consent.lock";
const LOCK_RETRY_MS = 5000;
const LOCK_STALE_MS = 30_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

async function readLockFile(lockPath: string): Promise<LockInfo | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const info = parsed as Record<string, unknown>;
    if (
      typeof info["pid"] !== "number" ||
      typeof info["token"] !== "string" ||
      typeof info["createdAt"] !== "string"
    ) {
      return null;
    }
    return {
      pid: info["pid"],
      token: info["token"],
      createdAt: info["createdAt"],
    };
  } catch {
    return null;
  }
}

async function isStaleLock(lockPath: string, info: LockInfo | null): Promise<boolean> {
  if (info === null) {
    // Unparseable lock: fall back to mtime age only.
    try {
      const stat = await fs.stat(lockPath);
      return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
  if (!pidAlive(info.pid)) return true;
  const created = Date.parse(info.createdAt);
  return Number.isNaN(created) ? false : Date.now() - created > LOCK_STALE_MS;
}

export interface ConsentLockOptions {
  /** Total acquire budget; default 5000 ms (R-E). */
  timeoutMs?: number;
}

export async function withConsentLock<T>(
  dir: string,
  fn: () => Promise<T>,
  options: ConsentLockOptions = {},
): Promise<T> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, LOCK_FILE);
  const token = randomUUID();
  const deadline = Date.now() + (options.timeoutMs ?? LOCK_RETRY_MS);
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }),
          "utf8",
        );
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      const info = await readLockFile(lockPath);
      if (await isStaleLock(lockPath, info)) {
        await fs.unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw aiError(
          "E_AI_CONSENT_REQUIRED",
          "AI consent storage is busy; try again shortly.",
          { reason: "lock-timeout" },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await fn();
  } finally {
    const current = await readLockFile(lockPath);
    if (current !== null && current.token === token) {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }
}

// --- Lifecycle (R-E): grant refuses resurrection; revoke always applies ---

export async function grantConsent(
  dir: string,
  intent: ConsentIntent,
  options: ConsentLockOptions & { startedAt?: Date } = {},
): Promise<ConsentRecord> {
  if (!intent.retentionAcknowledged) {
    throw aiError(
      "E_AI_POLICY_UNVERIFIED",
      "AI provider data-retention acknowledgement is required.",
    );
  }
  if (!HEX64.test(intent.repositoryId)) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "Consent repository identity is invalid.",
    );
  }
  if (
    !Number.isInteger(intent.maxPayloadBytes) ||
    intent.maxPayloadBytes < 1024 ||
    intent.maxPayloadBytes > HARD_MAX_PAYLOAD_BYTES
  ) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "Consent payload budget is out of range.",
    );
  }
  const startedAt = options.startedAt ?? new Date();
  return withConsentLock(
    dir,
    async () => {
      // Corrupt store: grant fails closed (revoke is the reset path, R-E).
      const store = await loadConsentStore(dir);
      const existing = store.records.find(
        (record) => record.repositoryId === intent.repositoryId,
      );
      if (
        existing !== undefined &&
        existing.revokedAt !== null &&
        Date.parse(existing.revokedAt) > startedAt.getTime()
      ) {
        throw aiError(
          "E_AI_CONSENT_REQUIRED",
          "Consent was revoked after this request began; run it again explicitly.",
          { reason: "revoked-during-grant" },
        );
      }
      const record: ConsentRecord = {
        repositoryId: intent.repositoryId,
        policyVersion: AI_CONSENT_POLICY_VERSION,
        providerKind: intent.providerKind,
        providerId: intent.providerId,
        endpointIdentity: intent.endpointIdentity,
        modelId: intent.modelId,
        promptVersion: intent.promptVersion,
        allowSnippets: false,
        maxPayloadBytes: intent.maxPayloadBytes,
        dataCategories: [...AI_DATA_CATEGORIES],
        retentionAcknowledged: true,
        grantedAt: new Date().toISOString(),
        revokedAt: null,
      };
      const rest = store.records.filter(
        (entry) => entry.repositoryId !== intent.repositoryId,
      );
      await saveConsentStore(dir, { version: 1, records: [...rest, record] });
      return record;
    },
    options,
  );
}

export interface RevokeResult {
  revoked: boolean;
  /** True when a corrupt store was replaced with an empty valid store. */
  resetCorruptStore: boolean;
}

/** Revocation always applies (R-E): never gated, no network required. */
export async function revokeConsent(
  dir: string,
  repositoryId: string,
  options: ConsentLockOptions = {},
): Promise<RevokeResult> {
  return withConsentLock(
    dir,
    async () => {
      let store: ConsentStore;
      try {
        store = await loadConsentStore(dir);
      } catch {
        await saveConsentStore(dir, emptyStore());
        return { revoked: false, resetCorruptStore: true };
      }
      const index = store.records.findIndex(
        (record) => record.repositoryId === repositoryId,
      );
      if (index < 0) return { revoked: false, resetCorruptStore: false };
      const record = store.records[index];
      if (record === undefined || record.revokedAt !== null) {
        return { revoked: false, resetCorruptStore: false };
      }
      const records = [...store.records];
      records[index] = { ...record, revokedAt: new Date().toISOString() };
      await saveConsentStore(dir, { version: 1, records });
      return { revoked: true, resetCorruptStore: false };
    },
    options,
  );
}

// --- Validation (R-D/R-J): exact-match binding, policy classification ---

export type PolicyClassification = "current" | "stale" | "unverifiable";

export function classifyPolicyVersion(version: string): PolicyClassification {
  if (version === AI_CONSENT_POLICY_VERSION) return "current";
  const match = /^ai-policy\/(\d+)\.(\d+)$/u.exec(version);
  if (match === null) return "unverifiable";
  const major = Number(match[1]);
  const currentMajor = Number(
    /^ai-policy\/(\d+)\./u.exec(AI_CONSENT_POLICY_VERSION)?.[1] ?? 1,
  );
  if (major > currentMajor) return "unverifiable";
  return "stale";
}

export interface ConsentExpectation {
  repositoryId: string;
  providerKind: ProviderKind;
  providerId: string;
  endpointIdentity: string;
  modelId: string;
  promptVersion: string;
  maxPayloadBytes: number;
}

function consentRequired(reason: string): Error {
  return aiError(
    "E_AI_CONSENT_REQUIRED",
    "Valid recorded AI consent is required for this repository and provider.",
    { reason },
  );
}

/**
 * Validate a loaded store against the current expectation. Every mismatch
 * fails closed with a typed reason (field names only — never record dumps).
 */
export function validateConsent(
  store: ConsentStore,
  expected: ConsentExpectation,
): ConsentRecord {
  const record = store.records.find(
    (entry) => entry.repositoryId === expected.repositoryId,
  );
  if (record === undefined) throw consentRequired("missing");
  const policy = classifyPolicyVersion(record.policyVersion);
  if (policy === "unverifiable") {
    throw aiError(
      "E_AI_POLICY_UNVERIFIED",
      "Stored AI consent policy version cannot be verified by this build.",
      { reason: "policy-unverifiable" },
    );
  }
  if (policy === "stale") throw consentRequired("stale-policy");
  if (!record.retentionAcknowledged) {
    throw aiError(
      "E_AI_POLICY_UNVERIFIED",
      "Stored AI consent lacks the retention acknowledgement.",
      { reason: "retention-unacknowledged" },
    );
  }
  if (record.revokedAt !== null) throw consentRequired("revoked");
  if (record.providerKind !== expected.providerKind) {
    throw consentRequired("provider-kind");
  }
  if (record.providerId !== expected.providerId) {
    throw consentRequired("provider");
  }
  if (record.endpointIdentity !== expected.endpointIdentity) {
    throw consentRequired("endpoint");
  }
  if (record.modelId !== expected.modelId) {
    throw consentRequired("model");
  }
  if (record.promptVersion !== expected.promptVersion) {
    throw consentRequired("prompt-version");
  }
  if (record.allowSnippets !== false) throw consentRequired("snippets");
  if (record.maxPayloadBytes !== expected.maxPayloadBytes) {
    throw consentRequired("payload-budget");
  }
  const categories = new Set(record.dataCategories);
  if (
    categories.size !== AI_DATA_CATEGORIES.length ||
    AI_DATA_CATEGORIES.some((category) => !categories.has(category))
  ) {
    throw consentRequired("data-categories");
  }
  return record;
}

/** Load (strict, fail-closed) and validate consent for one explanation. */
export async function checkConsent(
  dir: string,
  expected: ConsentExpectation,
): Promise<ConsentRecord> {
  const store = await loadConsentStore(dir);
  return validateConsent(store, expected);
}
