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
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/u;

/**
 * Calendar-valid ISO-8601 check (MEDIUM-1): regex shape plus real ranges
 * (month/day incl. leap years, time, offset) — Date.parse alone rolls
 * Feb-30 over and yields NaN for month-99, either of which would corrupt
 * the revocation-resurrection guard's comparisons.
 */
export function isValidTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
    month - 1
  ];
  if (daysInMonth === undefined || day < 1 || day > daysInMonth) return false;
  if (match[9] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 14 || offsetMinute > 59) return false;
    if (offsetHour === 14 && offsetMinute > 0) return false;
  }
  return Number.isFinite(Date.parse(value));
}

function timestampString(): z.ZodString {
  return z
    .string()
    .max(40)
    .refine((value) => isValidTimestamp(value), "expected valid ISO-8601 timestamp");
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
  // Path semantics follow the *target* platform parameter, not the host
  // module: a win32 APPDATA value must not fail isAbsolute under POSIX CI.
  const p = platform === "win32" ? path.win32 : path.posix;
  const override = env["CHANGEIMPACT_CONFIG_DIR"];
  if (override !== undefined && override.length > 0) {
    if (!p.isAbsolute(override)) {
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
    if (!p.isAbsolute(appData)) {
      throw aiError(
        "E_AI_PROVIDER_CONFIG",
        "APPDATA must be an absolute path.",
      );
    }
    return p.join(appData, "changeimpact");
  }
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg !== undefined && xdg.length > 0 && p.isAbsolute(xdg)) {
    return p.join(xdg, "changeimpact");
  }
  // Relative HOME is ignored in favor of the OS home lookup (LOW).
  const envHome = env["HOME"];
  const home =
    envHome !== undefined && envHome.length > 0 && p.isAbsolute(envHome)
      ? envHome
      : os.homedir();
  if (home.length === 0 || !p.isAbsolute(home)) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "HOME is not set; cannot locate the user config directory.",
    );
  }
  return p.join(home, ".config", "changeimpact");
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
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      return emptyStore();
    }
    throw corruptStoreError();
  }
  // Cap by stat before reading (LOW): never pull an oversized file in.
  if (!stat.isFile() || stat.size > MAX_STORE_BYTES) {
    throw corruptStoreError();
  }
  const bytes = await fs.readFile(file).catch(() => {
    throw corruptStoreError();
  });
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
  let checked: ConsentStore;
  try {
    checked = ConsentStoreSchema.parse(store);
  } catch {
    // Never leak a raw ZodError: callers get a typed config failure (M2).
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI consent record is invalid.",
    );
  }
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
    // Mode assertion happens BEFORE rename (M2): a failure here leaves the
    // previous store intact instead of reporting failure after persisting.
    if (process.platform !== "win32") {
      await fs.chmod(temp, 0o600).catch(() => undefined);
      await assertPosixModes(dir, temp);
    }
    await fs.rename(temp, target);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  // Best-effort hygiene: sweep crash-orphaned temp files older than a
  // minute and fsync the directory so the rename itself is durable.
  try {
    const entries = await fs.readdir(dir);
    for (const entry of entries) {
      // Only our own temp pattern — never unrelated user files (review).
      if (!entry.startsWith("ai-consent.json.") || !entry.endsWith(".tmp")) continue;
      const candidate = path.join(dir, entry);
      const stat = await fs.stat(candidate).catch(() => undefined);
      if (stat !== undefined && Date.now() - stat.mtimeMs > 60_000) {
        await fs.unlink(candidate).catch(() => undefined);
      }
    }
    if (process.platform !== "win32") {
      const dirHandle = await fs.open(dir, "r").catch(() => undefined);
      if (dirHandle !== undefined) {
        await dirHandle.sync().catch(() => undefined);
        await dirHandle.close().catch(() => undefined);
      }
    }
  } catch {
    // Hygiene is best-effort; the store itself is already saved.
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
    // ESRCH is the only proof of death; EPERM/other mean "assume alive"
    // (M3: never steal on an unprovable verdict).
    return (error as { code?: unknown }).code !== "ESRCH";
  }
}

async function readLockFile(lockPath: string): Promise<LockInfo | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const info = parsed as Record<string, unknown>;
    const pid = info["pid"];
    const token = info["token"];
    const createdAt = info["createdAt"];
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof token !== "string" ||
      token.length === 0 ||
      typeof createdAt !== "string" ||
      !isValidTimestamp(createdAt)
    ) {
      return null;
    }
    return { pid, token, createdAt };
  } catch {
    return null;
  }
}

/**
 * Staleness (M3): aged mtime always stales; a validated dead pid stales; a
 * validated live pid stales only when its (valid) createdAt is aged or in
 * the future beyond clock skew. Anything unparseable falls back to mtime,
 * which is fresh for a just-created lock — bounded, never permanent.
 */
async function isStaleLock(lockPath: string): Promise<boolean> {
  let stat;
  try {
    stat = await fs.stat(lockPath);
  } catch {
    return false;
  }
  if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
  const info = await readLockFile(lockPath);
  if (info === null) return false;
  if (!pidAlive(info.pid)) return true;
  const age = Date.now() - Date.parse(info.createdAt);
  return age > LOCK_STALE_MS || age < -5000;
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
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => undefined);
  }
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
      } catch (writeError) {
        // Orphan-lock cleanup (M3): never leave an empty lock bricking
        // later mutations for the stale window.
        await handle.close().catch(() => undefined);
        await fs.unlink(lockPath).catch(() => undefined);
        throw writeError;
      }
      await handle.close();
      acquired = true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      if (await isStaleLock(lockPath)) {
        // Steal by rename (M3): atomic single-winner removal of the stale
        // lock instead of an unlink race against a successor's lock.
        const trash = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          await fs.rename(lockPath, trash);
          await fs.unlink(trash).catch(() => undefined);
        } catch {
          // Lost the steal race; loop re-evaluates the current holder.
        }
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
  // Identity caps mirror ConsentRecordSchema (M2): typed failure here,
  // never a raw schema error from the save path.
  const identityFields: readonly (readonly [string, number])[] = [
    [intent.providerId, 128],
    [intent.endpointIdentity, 512],
    [intent.modelId, 200],
    [intent.promptVersion, 64],
  ];
  if (
    identityFields.some(
      ([value, max]) =>
        typeof value !== "string" || value.length === 0 || value.length > max,
    )
  ) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "Consent identity field is invalid.",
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
      if (existing === undefined && store.records.length >= MAX_RECORDS) {
        throw aiError(
          "E_AI_PROVIDER_CONFIG",
          "AI consent store is full.",
        );
      }
      if (existing !== undefined && existing.revokedAt !== null) {
        const revokedMs = Date.parse(existing.revokedAt);
        if (Number.isNaN(revokedMs)) {
          // Defense in depth (M1): an unparseable revocation blocks, never
          // silently compares false and resurrects.
          throw corruptStoreError();
        }
        if (revokedMs > startedAt.getTime()) {
          throw aiError(
            "E_AI_CONSENT_REQUIRED",
            "Consent was revoked after this request began; run it again explicitly.",
            { reason: "revoked-during-grant" },
          );
        }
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
  /** True when a record existed and was already revoked (LOW). */
  alreadyRevoked: boolean;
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
        return { revoked: false, resetCorruptStore: true, alreadyRevoked: false };
      }
      const index = store.records.findIndex(
        (record) => record.repositoryId === repositoryId,
      );
      if (index < 0) {
        return { revoked: false, resetCorruptStore: false, alreadyRevoked: false };
      }
      const record = store.records[index];
      if (record === undefined) {
        return { revoked: false, resetCorruptStore: false, alreadyRevoked: false };
      }
      if (record.revokedAt !== null) {
        return { revoked: false, resetCorruptStore: false, alreadyRevoked: true };
      }
      const records = [...store.records];
      records[index] = { ...record, revokedAt: new Date().toISOString() };
      await saveConsentStore(dir, { version: 1, records });
      return { revoked: true, resetCorruptStore: false, alreadyRevoked: false };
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
