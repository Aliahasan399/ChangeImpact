import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ScanConfigSchema, type ScanConfig } from "@changeimpact/core";
import { TOKEN_SCOPES, type TokenScope } from "@changeimpact/core/api";
import { z } from "zod";

/**
 * Local file-backed server store (ADR-033 §1/R-B/R-F): shared by the API
 * and the CLI token commands. Single-process adapter — mutations are
 * serialized by an in-directory lock; reads are stat-capped; writes are
 * atomic temp+rename. Phase 8 replaces this behind the same interfaces.
 */

export class ServerStoreError extends Error {
  readonly code:
    | "STORE_CONFIG"
    | "STORE_CORRUPT"
    | "STORE_IO"
    | "STORE_LOCK_TIMEOUT"
    | "STORE_CONFLICT"
    | "STORE_TOO_LARGE";
  constructor(code: ServerStoreError["code"], message: string) {
    super(message);
    this.name = "ServerStoreError";
    this.code = code;
  }
}

function configError(message: string): ServerStoreError {
  return new ServerStoreError("STORE_CONFIG", message);
}
function corruptError(): ServerStoreError {
  return new ServerStoreError("STORE_CORRUPT", "Server store data is invalid.");
}

/**
 * Resolve the server data directory (R-B): CHANGEIMPACT_SERVER_DATA_DIR
 * (absolute required) else <user-config>/changeimpact-server. Path
 * semantics follow the target platform parameter (testable cross-host).
 */
export function resolveServerDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const override = env["CHANGEIMPACT_SERVER_DATA_DIR"];
  if (override !== undefined && override.length > 0) {
    if (!p.isAbsolute(override)) {
      throw configError("CHANGEIMPACT_SERVER_DATA_DIR must be an absolute path.");
    }
    return override;
  }
  if (platform === "win32") {
    const appData = env["APPDATA"];
    if (appData === undefined || appData.length === 0) {
      throw configError("APPDATA is not set; cannot locate the server data directory.");
    }
    if (!p.isAbsolute(appData)) {
      throw configError("APPDATA must be an absolute path.");
    }
    return p.join(appData, "changeimpact-server");
  }
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg !== undefined && xdg.length > 0 && p.isAbsolute(xdg)) {
    return p.join(xdg, "changeimpact-server");
  }
  const envHome = env["HOME"];
  const home =
    envHome !== undefined && envHome.length > 0 && p.isAbsolute(envHome)
      ? envHome
      : os.homedir();
  if (home.length === 0 || !p.isAbsolute(home)) {
    throw configError("HOME is not set; cannot locate the server data directory.");
  }
  return p.join(home, ".config", "changeimpact-server");
}

/** Dedupe key for canonical repository paths (R-C). */
export function canonicalKeyFor(
  canonicalPath: string,
  platform: string = process.platform,
): string {
  return platform === "win32" ? canonicalPath.toLowerCase() : canonicalPath;
}

/** Safe display name from a canonical path basename (L3). */
export function displayNameForPath(
  canonicalPath: string,
  platform: string = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = p.basename(canonicalPath);
  const cleaned = [...base.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim()]
    .slice(0, 128)
    .join("");
  return cleaned.length > 0 ? cleaned : "repository";
}

// --- Lock (adapted from the consent store's proven pattern, ADR R-B) ---

const LOCK_FILE = "store.lock";
const LOCK_STALE_MS = 30_000;

interface LockInfo {
  pid: number;
  token: string;
  createdAt: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ESRCH";
  }
}

async function readLockFile(lockPath: string): Promise<LockInfo | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const info = parsed as Record<string, unknown>;
    if (
      typeof info["pid"] !== "number" ||
      !Number.isSafeInteger(info["pid"]) ||
      (info["pid"] as number) <= 0 ||
      typeof info["token"] !== "string" ||
      typeof info["createdAt"] !== "string" ||
      Number.isNaN(Date.parse(info["createdAt"] as string))
    ) {
      return null;
    }
    return {
      pid: info["pid"] as number,
      token: info["token"] as string,
      createdAt: info["createdAt"] as string,
    };
  } catch {
    return null;
  }
}

async function lockIsStale(lockPath: string): Promise<boolean> {
  let stat;
  try {
    stat = await fs.stat(lockPath);
  } catch {
    return false;
  }
  // Fresh mtime (recent create or heartbeat refresh) + live pid is never
  // stale — createdAt age alone must not steal from a live holder (D1).
  if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
  const info = await readLockFile(lockPath);
  if (info === null) return false;
  return !pidAlive(info.pid);
}

export async function withStoreLock<T>(
  dir: string,
  fn: () => Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  await ensureDir(dir);
  const lockPath = path.join(dir, LOCK_FILE);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            token,
            createdAt: new Date().toISOString(),
          }),
          "utf8",
        );
      } catch (writeError) {
        // Unlink only our own lock (token check), never a successor's.
        await handle.close().catch(() => undefined);
        const current = await readLockFile(lockPath);
        if (current === null || current.token === token) {
          await fs.unlink(lockPath).catch(() => undefined);
        }
        throw writeError;
      }
      await handle.close();
      acquired = true;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        // Transient Windows sharing violation on lock creation: retry
        // until the acquire deadline instead of failing the operation.
        if (Date.now() >= deadline) {
          throw new ServerStoreError(
            "STORE_LOCK_TIMEOUT",
            "Server store is busy; try again shortly.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (code !== "EEXIST") throw error;
      if (await lockIsStale(lockPath)) {
        const trash = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          await fs.rename(lockPath, trash);
          await fs.unlink(trash).catch(() => undefined);
        } catch {
          // Lost the steal race; loop re-evaluates (deadline-checked).
          if (Date.now() >= deadline) {
            throw new ServerStoreError(
              "STORE_LOCK_TIMEOUT",
              "Server store is busy; try again shortly.",
            );
          }
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new ServerStoreError(
          "STORE_LOCK_TIMEOUT",
          "Server store is busy; try again shortly.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  // Heartbeat (MEDIUM-5): a holder whose mutation legitimately exceeds
  // the stale window refreshes mtime so its lock is never stealable.
  const heartbeat = setInterval(() => {
    void fs.utimes(lockPath, new Date(), new Date()).catch(() => undefined);
  }, 5000);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    const current = await readLockFile(lockPath);
    if (current !== null && current.token === token) {
      // Release via rename-to-trash + token verify (MEDIUM-5): if we
      // renamed a successor's lock by race, link it back when free.
      const trash = `${lockPath}.release.${process.pid}.${randomUUID()}`;
      try {
        await fs.rename(lockPath, trash);
        const moved = await readLockFile(trash);
        if (moved !== null && moved.token === token) {
          await fs.unlink(trash).catch(() => undefined);
        } else {
          await fs.link(trash, lockPath).catch(() => undefined);
          await fs.unlink(trash).catch(() => undefined);
        }
      } catch {
        // Lock already gone (stolen and released) — nothing to do.
      }
    }
  }
}

// --- Atomic JSON IO ---

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => undefined);
  }
}

async function assertPosixModes(dir: string, file: string): Promise<void> {
  if (process.platform === "win32") return;
  const dirMode = (await fs.stat(dir)).mode & 0o777;
  const fileMode = (await fs.stat(file)).mode & 0o777;
  if ((dirMode & 0o077) !== 0 || (fileMode & 0o077) !== 0) {
    throw configError(
      "Server store permissions could not be restricted to the user.",
    );
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeTextAtomic(file, `${JSON.stringify(value)}\n`);
}

async function writeTextAtomic(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  await ensureDir(dir);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(temp, "wx", 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await fs.chmod(temp, 0o600).catch(() => undefined);
      await assertPosixModes(dir, temp);
    }
    // Windows transient sharing violations (AV/indexers) make rename
    // intermittently EPERM/EBUSY/EACCES — bounded retry (Windows only
    // manifests; harmless elsewhere).
    let renameAttempts = 0;
    for (;;) {
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const transient =
          code === "EPERM" || code === "EBUSY" || code === "EACCES";
        renameAttempts += 1;
        if (!transient || renameAttempts > 5) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, 100 * renameAttempts),
        );
      }
    }
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  // Sweep crash-orphaned temps of this exact file older than a minute.
  try {
    const base = path.basename(file);
    for (const entry of await fs.readdir(dir)) {
      if (!entry.startsWith(`${base}.`) || !entry.endsWith(".tmp")) continue;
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
    // Hygiene is best-effort.
  }
}

const MAX_METADATA_BYTES = 1024 * 1024;

async function readJsonCapped<T>(
  file: string,
  schema: z.ZodType<T>,
  maxBytes: number = MAX_METADATA_BYTES,
): Promise<T> {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    throw corruptError();
  }
  if (!stat.isFile() || stat.size > maxBytes) throw corruptError();
  const bytes = await fs.readFile(file).catch(() => {
    throw corruptError();
  });
  if (bytes.length > maxBytes) throw corruptError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw corruptError();
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw corruptError();
  return result.data;
}

// --- Records ---

export const TOKEN_SCOPES_SET = new Set<string>([
  "repo:read",
  "analysis:run",
  "report:read",
  "ai:invoke",
  "admin",
]);

export const TokenRecordSchema = z.strictObject({
  tokenId: z.string().uuid(),
  workspaceId: z.string().min(1),
  secretHash: z.string().regex(/^[a-f0-9]{64}$/u),
  scopes: z.array(z.enum(TOKEN_SCOPES)).max(16),
  label: z.string().max(128).nullable(),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1).nullable(),
  revokedAt: z.string().min(1).nullable(),
});
export type TokenRecord = z.infer<typeof TokenRecordSchema>;

const TokenFileSchema = z.strictObject({
  version: z.literal(1),
  tokens: z.array(TokenRecordSchema).max(1000),
});

export const RepositoryRecordSchema = z.strictObject({
  id: z.string().uuid(),
  workspaceId: z.string().min(1),
  canonicalPath: z.string().min(1),
  canonicalKey: z.string().min(1),
  gitRepositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
  displayName: z.string().min(1).max(128),
  createdAt: z.string().min(1),
});
export type RepositoryRecord = z.infer<typeof RepositoryRecordSchema>;

const RepositoriesFileSchema = z.strictObject({
  version: z.literal(1),
  repositories: z.array(RepositoryRecordSchema).max(10_000),
});

export const RUN_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const SseEventRecordSchema = z.strictObject({
  seq: z.number().int().positive(),
  runId: z.string().uuid(),
  type: z.enum(["stage", "progress", "done", "error"]),
  timestamp: z.string().min(1),
  stage: z.string().min(1).optional(),
  stageIndex: z.number().int().nonnegative().optional(),
  stageCount: z.number().int().positive().optional(),
  code: z.string().min(1).optional(),
});
export type SseEventRecord = z.infer<typeof SseEventRecordSchema>;

const RunSummaryCountsSchema = z.strictObject({
  findingCount: z.number().int().nonnegative(),
  evidenceCount: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  recommendationCount: z.number().int().nonnegative(),
  testGapCount: z.number().int().nonnegative(),
  riskAssessmentCount: z.number().int().nonnegative(),
});
export type RunSummaryCounts = z.infer<typeof RunSummaryCountsSchema>;

/**
 * Run record = workspace-bearing envelope (ADR-033 R-F) binding the
 * report pair and the idempotency claim. Report JSON gains no fields.
 */
export const RunRecordSchema = z.strictObject({
  id: z.string().uuid(),
  workspaceId: z.string().min(1),
  apiRepositoryId: z.string().uuid(),
  gitRepositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
  status: z.enum(RUN_STATUSES),
  base: z.string().min(1),
  head: z.string().min(1).nullable(),
  worktree: z.boolean(),
  comparison: z.enum(["merge-base", "direct"]),
  includeUntracked: z.boolean(),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
  idempotencyKeyHash: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAt: z.string().min(1),
  startedAt: z.string().min(1).nullable(),
  completedAt: z.string().min(1).nullable(),
  analysisId: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  errorCode: z.string().min(1).nullable(),
  partial: z.boolean().nullable(),
  summary: RunSummaryCountsSchema.nullable(),
  effectiveScanConfig: ScanConfigSchema.nullable().optional(),
  claimedBy: z.string().min(1).nullable().optional(),
  leaseExpiresAt: z.string().min(1).nullable().optional(),
  fenceToken: z.number().int().nonnegative().optional(),
  attempts: z.number().int().nonnegative().optional(),
  cancelRequestedAt: z.string().min(1).nullable().optional(),
  deadLetterAt: z.string().min(1).nullable().optional(),
  nextEventSeq: z.number().int().positive(),
  events: z.array(SseEventRecordSchema).max(500),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const RunIndexEntrySchema = z.strictObject({
  runId: z.string().uuid(),
  workspaceId: z.string().min(1),
  apiRepositoryId: z.string().uuid(),
  status: z.enum(RUN_STATUSES),
  createdAt: z.string().min(1),
  idempotencyKeyHash: z.string().regex(/^[a-f0-9]{64}$/u),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type RunIndexEntry = z.infer<typeof RunIndexEntrySchema>;

const RunsIndexSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(RunIndexEntrySchema).max(10_000),
});

// --- GitHub webhook inbox + bindings (ADR-034 R-H/R-I/R-K) ---

export const GITHUB_DELIVERY_STATES = [
  "queued",
  "processing",
  "waiting-for-mirror",
  "held",
  "completed",
  "failed",
  "superseded",
] as const;
export type GitHubDeliveryState = (typeof GITHUB_DELIVERY_STATES)[number];

export const GITHUB_DELIVERY_TRANSITIONS: Readonly<
  Record<GitHubDeliveryState, readonly GitHubDeliveryState[]>
> = {
  queued: ["processing", "waiting-for-mirror", "held", "failed", "superseded"],
  processing: ["completed", "failed", "waiting-for-mirror", "superseded", "queued"],
  "waiting-for-mirror": ["queued", "failed", "completed"],
  held: ["queued", "failed", "superseded"],
  completed: ["superseded"],
  failed: ["queued", "superseded"],
  superseded: [],
};

const HEX40 = /^[0-9a-f]{40}$/iu;

// NOTE (no-downgrade): files written by P7-3+ binaries carry the additive
// outcome/checkRunId/commentId/publishedAt keys under version 1; a
// pre-P7-3 binary reads them as corrupt (strictObject). Drain the inbox
// or upgrade before any rollback.
export const GitHubDeliveryRecordSchema = z.strictObject({
  deliveryId: z.string().uuid(),
  workspaceId: z.string().min(1),
  installationId: z.number().int().positive().nullable(),
  repositoryId: z.number().int().positive(),
  pullNumber: z.number().int().positive(),
  action: z.string().min(1).max(64),
  draft: z.boolean(),
  baseSha: z.string().regex(HEX40),
  headSha: z.string().regex(HEX40),
  baseRepositoryId: z.number().int().positive(),
  headRepositoryId: z.number().int().positive().nullable(),
  state: z.enum(GITHUB_DELIVERY_STATES),
  attempts: z.number().int().nonnegative(),
  lastErrorCode: z.string().min(1).max(128).nullable(),
  runId: z.string().uuid().nullable(),
  semanticKey: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  // Strict operator-config shape (no secret-shaped keys can persist):
  // mirrors EffectiveGitHubConfig in @changeimpact/github.
  effectiveConfig: z
    .strictObject({
      failOn: z.enum(["low", "medium", "high", "critical"]),
      prCommentMaxFindings: z.number().int().min(1).max(50),
      scanConfig: ScanConfigSchema,
      policyVersion: z.literal("github-policy/1"),
    })
    .nullable(),
  outcome: z
    .strictObject({
      kind: z.enum(["completed", "unsupported", "failed"]),
      reason: z.string().max(256).nullable(),
      conclusion: z.enum(["success", "failure", "neutral"]).nullable(),
    })
    .nullable()
    .optional(),
  checkRunId: z.number().int().positive().nullable().optional(),
  commentId: z.number().int().positive().nullable().optional(),
  publishedAt: z.string().min(1).nullable().optional(),
  publishAttempts: z.number().int().nonnegative().optional(),
  annotationsSent: z.number().int().nonnegative().optional(),
  claimedBy: z.string().min(1).nullable().optional(),
  leaseExpiresAt: z.string().min(1).nullable().optional(),
  fenceToken: z.number().int().nonnegative().optional(),
  nextRetryAt: z.string().min(1).nullable().optional(),
  receivedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type GitHubDeliveryRecord = z.infer<typeof GitHubDeliveryRecordSchema>;
export interface GitHubEffectiveConfigRecord {
  failOn: "low" | "medium" | "high" | "critical";
  prCommentMaxFindings: number;
  scanConfig: ScanConfig;
  policyVersion: "github-policy/1";
}
export type GitHubDeliveryOutcome = NonNullable<
  GitHubDeliveryRecord["outcome"]
>;

export interface NewGitHubDelivery {
  deliveryId: string;
  workspaceId: string;
  installationId: number | null;
  repositoryId: number;
  pullNumber: number;
  action: string;
  draft: boolean;
  baseSha: string;
  headSha: string;
  baseRepositoryId: number;
  headRepositoryId: number | null;
  /** Resolved operator config persisted at acceptance (ADR-034 A2/A7). */
  effectiveConfig?: GitHubEffectiveConfigRecord | null | undefined;
}

const GitHubDeliveriesFileSchema = z.strictObject({
  version: z.literal(1),
  records: z.array(GitHubDeliveryRecordSchema).max(10_000),
});

export const GitHubBindingSchema = z.strictObject({
  githubRepositoryId: z.number().int().positive(),
  apiRepositoryId: z.string().uuid(),
  workspaceId: z.string().min(1),
  createdAt: z.string().min(1),
});
export type GitHubBinding = z.infer<typeof GitHubBindingSchema>;

const GitHubBindingsFileSchema = z.strictObject({
  version: z.literal(1),
  bindings: z.array(GitHubBindingSchema).max(10_000),
});

const MAX_GITHUB_DELIVERIES = 10_000;
const GITHUB_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Deliveries/bindings files legitimately exceed the 1 MiB metadata cap at
// their count ceilings (~600 B/record); read them with a file-appropriate
// cap so the store can never brick itself by succeeding (review F1).
const MAX_GITHUB_FILE_BYTES = 16 * 1024 * 1024;
const MAX_GITHUB_ATTEMPTS = 5;

export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ["running", "cancelled", "failed"],
  running: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

const MAX_RETAINED_EVENTS = 500;
const MAX_RETAINED_EVENT_BYTES = 256 * 1024;
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

export const ServerMetaSchema = z.strictObject({
  version: z.literal(1),
  workspaceId: z.string().uuid(),
});

export interface TokenPrincipal {
  tokenId: string;
  workspaceId: string;
  scopes: TokenScope[];
  expiresAt: string | null;
}

export interface CreatedToken {
  record: TokenRecord;
  /** Shown once at creation; never persisted. */
  rawToken: string;
}

/** Validate-on-write: never persist a record our own readers would reject. */
function parseStoreWrite<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ServerStoreError("STORE_CONFIG", "Invalid GitHub store record.");
  }
  return result.data;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Report artifacts live outside the metadata store (ADR-035 R-B): the
 * file-backed implementation writes the report pair under the server
 * data dir; database adapters keep only hashes/lengths in rows.
 */
export interface ArtifactStore {
  saveReports(
    runId: string,
    impactJson: string,
    changeJson: string,
  ): Promise<void>;
  loadReportText(
    runId: string,
    kind: "impact" | "change",
  ): Promise<string | null>;
  /** Readiness probe (A11/A17): storage present and writable. */
  probe(): Promise<void>;
}

export class FileArtifactStore implements ArtifactStore {
  constructor(readonly dir: string) {}

  /** Readiness probe: artifact root exists and is readable/writable. */
  async probe(): Promise<void> {
    const stat = await fs.stat(this.dir).catch(() => null);
    if (stat === null || !stat.isDirectory()) {
      throw new ServerStoreError(
        "STORE_CORRUPT",
        "Artifact store directory is unavailable.",
      );
    }
    const constants = (await import("node:fs")).constants;
    await fs
      .access(this.dir, constants.R_OK | constants.W_OK)
      .catch(() => {
        throw new ServerStoreError(
          "STORE_CORRUPT",
          "Artifact store directory is not writable.",
        );
      });
  }

  private reportPath(runId: string, kind: "impact" | "change"): string {
    return path.join(this.dir, "reports", runId, `${kind}.json`);
  }

  /**
   * Persist the report pair. The two files are NOT atomic as a pair:
   * readers must gate on run status `completed` (and treat a missing
   * half as corrupt), never on file existence alone (P6-3 contract).
   */
  async saveReports(
    runId: string,
    impactJson: string,
    changeJson: string,
  ): Promise<void> {
    for (const text of [impactJson, changeJson]) {
      if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "Report artifact exceeds the size limit.",
        );
      }
    }
    await writeTextAtomic(this.reportPath(runId, "impact"), impactJson);
    await writeTextAtomic(this.reportPath(runId, "change"), changeJson);
  }

  async loadReportText(
    runId: string,
    kind: "impact" | "change",
  ): Promise<string | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    const file = this.reportPath(runId, kind);
    const stat = await fs.stat(file).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === "ENOENT") return null;
      throw corruptError();
    });
    if (stat === null) return null;
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) throw corruptError();
    const text = await fs.readFile(file, "utf8").catch(() => {
      throw corruptError();
    });
    if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
      throw corruptError();
    }
    return text;
  }
}

/** Security-relevant audit record (ADR-035 A12). */
export interface AuditEventInput {
  event: string;
  workspaceId?: string | null | undefined;
  tokenId?: string | null | undefined;
  actor?: string | null | undefined;
  subjectId?: string | null | undefined;
  data?: Record<string, unknown> | null | undefined;
}

export interface AuditEventRecord {
  id: string;
  event: string;
  workspaceId: string | null;
  tokenId: string | null;
  actor: string | null;
  subjectId: string | null;
  createdAt: string;
}

export interface RetentionOptions {
  dryRun?: boolean | undefined;
  batchSize?: number | undefined;
  now?: string | undefined;
}

export interface RetentionReport {
  dryRun: boolean;
  githubDeliveries: number;
  outboxRows: number;
  auditEvents: number;
}

/** Worker lease fence (ADR-035 A6): stale-fence writes conflict. */
export interface LeaseFence {
  claimedBy: string;
  fenceToken: number;
}

export interface ListRunsPageCursor {
  createdAt: string;
  runId: string;
}

export interface ListRunsPageInput {
  cursor?: ListRunsPageCursor | null | undefined;
  limit: number;
  status?: RunStatus | undefined;
  repositoryId?: string | undefined;
}

export interface ListRunsPageResult {
  runs: RunRecord[];
  nextCursor: ListRunsPageCursor | null;
  corruptRunCount: number;
}

export type RunTransitionPatch = Partial<
  Pick<
    RunRecord,
    | "startedAt"
    | "completedAt"
    | "analysisId"
    | "errorCode"
    | "partial"
    | "summary"
    | "effectiveScanConfig"
    | "claimedBy"
    | "leaseExpiresAt"
    | "fenceToken"
    | "attempts"
    | "cancelRequestedAt"
    | "deadLetterAt"
  >
>;

export interface GitHubDeliveryPatch {
  state?: GitHubDeliveryState | undefined;
  attempts?: number | undefined;
  lastErrorCode?: string | null | undefined;
  runId?: string | null | undefined;
  semanticKey?: string | null | undefined;
  effectiveConfig?: GitHubEffectiveConfigRecord | null | undefined;
  outcome?:
    | {
        kind: "completed" | "unsupported" | "failed";
        reason: string | null;
        conclusion: "success" | "failure" | "neutral" | null;
      }
    | null
    | undefined;
  checkRunId?: number | null | undefined;
  commentId?: number | null | undefined;
  publishedAt?: string | null | undefined;
  publishAttempts?: number | undefined;
  annotationsSent?: number | undefined;
  headSha?: string | undefined;
  baseSha?: string | undefined;
  draft?: boolean | undefined;
  nextRetryAt?: string | null | undefined;
}

/**
 * Storage abstraction consumed by the API server (ADR-035 R-A/A4).
 * Token creation stays CLI-only via {@link TokenAdminStore}; the API
 * surface needs verification only. Claim/heartbeat/requeue operations
 * are worker-facing (ADR-035 A2/A6/A16) and DB-atomic in the Postgres
 * adapter; the file adapter serializes them under its store lock.
 */
export interface ServerStore {
  init(): Promise<{ workspaceId: string }>;
  validateReady(): Promise<void>;
  workspaceId(): Promise<string>;
  cursorKey(): Promise<string>;
  verifyToken(rawToken: string): Promise<TokenPrincipal | null>;
  registerRepository(input: {
    workspaceId: string;
    canonicalPath: string;
    canonicalKey: string;
    gitRepositoryId: string;
    displayName: string;
  }): Promise<{ record: RepositoryRecord; created: boolean }>;
  listRepositories(workspaceId: string): Promise<RepositoryRecord[]>;
  getRepository(
    workspaceId: string,
    id: string,
  ): Promise<RepositoryRecord | null>;
  createRunIdempotent(input: {
    workspaceId: string;
    apiRepositoryId: string;
    gitRepositoryId: string;
    base: string;
    head: string | null;
    worktree: boolean;
    comparison: "merge-base" | "direct";
    includeUntracked: boolean;
    requestHash: string;
    idempotencyKeyHash: string;
    effectiveScanConfig?: ScanConfig | null | undefined;
  }): Promise<{ record: RunRecord; created: boolean }>;
  getRun(workspaceId: string, runId: string): Promise<RunRecord | null>;
  listRunIndex(workspaceId: string): Promise<RunIndexEntry[]>;
  listRunsPage(
    workspaceId: string,
    input: ListRunsPageInput,
  ): Promise<ListRunsPageResult>;
  transitionRun(
    workspaceId: string,
    runId: string,
    to: RunStatus,
    patch?: RunTransitionPatch,
    fence?: LeaseFence,
  ): Promise<RunRecord>;
  /**
   * Set cancelRequestedAt on a queued/running run (ADR-035 A6).
   * Returns false when the run is absent, foreign, terminal, or
   * already flagged. Running runs observe the flag at stage
   * boundaries in the worker (file mode rejects at the API layer).
   */
  requestCancellation(
    workspaceId: string,
    runId: string,
  ): Promise<boolean>;
  claimRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<RunRecord | null>;
  heartbeatRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean>;
  requeueExpiredRun(
    workspaceId: string,
    runId: string,
    now: string,
  ): Promise<RunRecord | null>;
  appendEvent(
    workspaceId: string,
    runId: string,
    event: {
      type: SseEventRecord["type"];
      stage?: string | undefined;
      stageIndex?: number | undefined;
      stageCount?: number | undefined;
      code?: string | undefined;
    },
    fence?: LeaseFence | "system",
  ): Promise<SseEventRecord>;
  listRunEvents(
    workspaceId: string,
    runId: string,
    afterSeq: number,
  ): Promise<SseEventRecord[]>;
  saveReports(
    runId: string,
    impactJson: string,
    changeJson: string,
    fence?: LeaseFence,
  ): Promise<void>;
  loadReportText(
    runId: string,
    kind: "impact" | "change",
  ): Promise<string | null>;
  recordGitHubDelivery(
    input: NewGitHubDelivery,
  ): Promise<{
    record: GitHubDeliveryRecord;
    deduplicated: boolean;
    requeued: boolean;
  }>;
  getGitHubDelivery(
    deliveryId: string,
    workspaceId?: string,
  ): Promise<GitHubDeliveryRecord | null>;
  listGitHubDeliveries(
    states?: readonly GitHubDeliveryState[],
    limit?: number,
  ): Promise<GitHubDeliveryRecord[]>;
  listUnpublishedGitHubDeliveries(
    limit?: number,
  ): Promise<GitHubDeliveryRecord[]>;
  supersedeOpenDeliveriesForPull(
    workspaceId: string,
    repositoryId: number,
    pullNumber: number,
    headSha?: string,
  ): Promise<number>;
  updateGitHubDelivery(
    deliveryId: string,
    patch: GitHubDeliveryPatch,
    fence?: LeaseFence,
  ): Promise<GitHubDeliveryRecord | null>;
  claimDelivery(
    deliveryId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<GitHubDeliveryRecord | null>;
  heartbeatDelivery(
    deliveryId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean>;
  requeueExpiredDelivery(
    deliveryId: string,
    now: string,
  ): Promise<GitHubDeliveryRecord | null>;
  putGitHubBinding(input: {
    workspaceId: string;
    githubRepositoryId: number;
    apiRepositoryId: string;
  }): Promise<GitHubBinding>;
  listGitHubBindings(workspaceId: string): Promise<GitHubBinding[]>;
  getGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<GitHubBinding | null>;
  deleteGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<boolean>;
  recoverInterruptedRuns(
    workspaceId: string,
  ): Promise<{ recovered: number; corrupt: number }>;
  recoverGitHubDeliveries(): Promise<{
    recovered: number;
    pruned: number;
    exhausted: number;
  }>;
  /** Queryable security audit sink (PostgreSQL adapter only). */
  recordAuditEvent?(input: AuditEventInput): Promise<void>;
  listAuditEvents?(limit: number): Promise<AuditEventRecord[]>;
  /** Batched retention cleanup (ADR-035 R-F/A12, PG single authority). */
  runRetention?(options: RetentionOptions): Promise<RetentionReport>;
}

/** CLI token administration (ADR-035 A4): file adapter or Postgres. */
export interface TokenAdminStore {
  init(): Promise<{ workspaceId: string }>;
  workspaceId(): Promise<string>;
  listTokens(workspaceId: string): Promise<TokenRecord[]>;
  createToken(input: {
    workspaceId: string;
    scopes: readonly string[];
    label: string | null;
    expiresAt: string | null;
  }): Promise<CreatedToken>;
  revokeToken(workspaceId: string, tokenId: string): Promise<boolean>;
}

export class FileServerStore implements ServerStore, TokenAdminStore {
  readonly dir: string;
  readonly artifacts: FileArtifactStore;
  private initialized = false;
  private tokenCache: {
    mtimeMs: number;
    size: number;
    tokens: TokenRecord[];
  } | null = null;

  constructor(dir: string) {
    this.dir = dir;
    this.artifacts = new FileArtifactStore(dir);
  }

  private metaPath(): string {
    return path.join(this.dir, "server.json");
  }
  private tokensPath(): string {
    return path.join(this.dir, "tokens.json");
  }
  private repositoriesPath(): string {
    return path.join(this.dir, "repositories.json");
  }
  private cursorKeyPath(): string {
    return path.join(this.dir, "cursor.key");
  }
  private runsIndexPath(): string {
    return path.join(this.dir, "runs-index.json");
  }
  private runPath(runId: string): string {
    return path.join(this.dir, "runs", `${runId}.json`);
  }
  private reportPath(runId: string, kind: "impact" | "change"): string {
    return path.join(this.dir, "reports", runId, `${kind}.json`);
  }
  private githubDeliveriesPath(): string {
    return path.join(this.dir, "github-deliveries.json");
  }
  private githubBindingsPath(): string {
    return path.join(this.dir, "github-bindings.json");
  }

  /** Idempotent init: wx-create files; a racing loser reads the winner. */
  async init(): Promise<{ workspaceId: string }> {
    await ensureDir(this.dir);
    const meta = await this.createIfMissing(
      this.metaPath(),
      { version: 1, workspaceId: randomUUID() },
      ServerMetaSchema,
    );
    await this.createIfMissing(this.cursorKeyPath(), null, null, () =>
      randomBytes(32).toString("hex"),
    );
    await this.createIfMissing(this.tokensPath(), { version: 1, tokens: [] }, TokenFileSchema);
    await this.createIfMissing(
      this.repositoriesPath(),
      { version: 1, repositories: [] },
      RepositoriesFileSchema,
    );
    await this.createIfMissing(
      this.runsIndexPath(),
      { version: 1, entries: [] },
      RunsIndexSchema,
    );
    await this.createIfMissing(
      this.githubDeliveriesPath(),
      { version: 1, records: [] },
      GitHubDeliveriesFileSchema,
      undefined,
      MAX_GITHUB_FILE_BYTES,
    );
    await this.createIfMissing(
      this.githubBindingsPath(),
      { version: 1, bindings: [] },
      GitHubBindingsFileSchema,
      undefined,
      MAX_GITHUB_FILE_BYTES,
    );
    // Validate existing files fail-closed at boot (incl. cursor key).
    await readJsonCapped(this.tokensPath(), TokenFileSchema);
    await readJsonCapped(this.repositoriesPath(), RepositoriesFileSchema);
    await this.readCursorKeyFile();
    this.initialized = true;
    return { workspaceId: meta.workspaceId };
  }

  /**
   * Validate-only readiness (MEDIUM-4): parses every store file without
   * creating anything — a deleted file is reported, never recreated.
   */
  async validateReady(): Promise<void> {
    await readJsonCapped(this.metaPath(), ServerMetaSchema);
    await readJsonCapped(this.tokensPath(), TokenFileSchema);
    await readJsonCapped(this.repositoriesPath(), RepositoriesFileSchema);
    await readJsonCapped(this.runsIndexPath(), RunsIndexSchema);
    await readJsonCapped(this.githubDeliveriesPath(), GitHubDeliveriesFileSchema, MAX_GITHUB_FILE_BYTES);
    await readJsonCapped(this.githubBindingsPath(), GitHubBindingsFileSchema, MAX_GITHUB_FILE_BYTES);
    const keyText = await fs.readFile(this.cursorKeyPath(), "utf8").catch(() => {
      throw corruptError();
    });
    if (!/^[a-f0-9]{64}$/u.test(keyText.trim())) throw corruptError();
  }

  /**
   * Publish-if-absent via temp file + hard link (MEDIUM-2): the final
   * path appears atomically complete or not at all, so a crashed winner
   * can never leave a partial file bricking later init() calls.
   */
  private async createIfMissing<T>(
    file: string,
    value: T | null,
    schema: z.ZodType<T> | null,
    textFactory?: () => string,
    maxBytes: number = MAX_METADATA_BYTES,
  ): Promise<T> {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        const body =
          textFactory !== undefined ? `${textFactory()}\n` : `${JSON.stringify(value)}\n`;
        await handle.writeFile(body, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await fs.link(temp, file);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "EEXIST") {
          // Loser (or pre-existing): read the winner's content below.
        } else if (
          code === "EPERM" ||
          code === "EXDEV" ||
          code === "ENOTSUP" ||
          code === "ENOSYS"
        ) {
          // Filesystem without hardlinks: publish by rename only while
          // the target is still absent (best-effort race on exotic FS).
          const exists = await fs
            .stat(file)
            .then(() => true)
            .catch(() => false);
          if (!exists) await fs.rename(temp, file);
        } else {
          throw error;
        }
      }
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
    if (textFactory !== undefined) {
      const text = await fs.readFile(file, "utf8");
      return text.trim() as T;
    }
    if (schema === null) throw corruptError();
    return readJsonCapped(file, schema, maxBytes);
  }

  async workspaceId(): Promise<string> {
    if (!this.initialized) await this.init();
    const meta = await readJsonCapped(this.metaPath(), ServerMetaSchema);
    return meta.workspaceId;
  }

  private async readCursorKeyFile(): Promise<string> {
    const text = await fs.readFile(this.cursorKeyPath(), "utf8").catch(() => {
      throw corruptError();
    });
    const key = text.trim();
    if (!/^[a-f0-9]{64}$/u.test(key)) throw corruptError();
    return key;
  }

  /** HMAC key material for pagination cursors (hex string, 64 chars). */
  async cursorKey(): Promise<string> {
    if (!this.initialized) await this.init();
    return this.readCursorKeyFile();
  }

  // --- Tokens (read-through cache: stat per call, R-B) ---

  private async loadTokensFresh(): Promise<TokenRecord[]> {
    const file = this.tokensPath();
    const stat = await fs.stat(file).catch(() => {
      throw corruptError();
    });
    if (
      this.tokenCache !== null &&
      this.tokenCache.mtimeMs === stat.mtimeMs &&
      this.tokenCache.size === stat.size
    ) {
      return this.tokenCache.tokens;
    }
    const parsed = await readJsonCapped(file, TokenFileSchema);
    this.tokenCache = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      tokens: parsed.tokens,
    };
    return parsed.tokens;
  }

  async listTokens(workspaceId: string): Promise<TokenRecord[]> {
    if (!this.initialized) await this.init();
    const tokens = await this.loadTokensFresh();
    return tokens.filter((record) => record.workspaceId === workspaceId);
  }

  async createToken(input: {
    workspaceId: string;
    scopes: readonly string[];
    label: string | null;
    expiresAt: string | null;
  }): Promise<CreatedToken> {
    if (!this.initialized) await this.init();
    if (
      input.scopes.length === 0 ||
      input.scopes.some((scope) => !TOKEN_SCOPES_SET.has(scope))
    ) {
      throw configError("Token scopes are invalid.");
    }
    if (input.label !== null && input.label.length > 128) {
      throw configError("Token label is too long.");
    }
    return withStoreLock(this.dir, async () => {
      const parsed = await readJsonCapped(this.tokensPath(), TokenFileSchema);
      if (parsed.tokens.length >= 1000) {
        throw configError("Token store is full.");
      }
      const tokenId = randomUUID();
      const secret = randomBytes(32).toString("base64url");
      const record: TokenRecord = {
        tokenId,
        workspaceId: input.workspaceId,
        secretHash: sha256Hex(secret),
        scopes: [...input.scopes] as TokenScope[],
        label: input.label,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
        revokedAt: null,
      };
      await writeJsonAtomic(this.tokensPath(), {
        version: 1,
        tokens: [...parsed.tokens, record],
      });
      this.tokenCache = null;
      return { record, rawToken: `ci_${tokenId}.${secret}` };
    });
  }

  async revokeToken(workspaceId: string, tokenId: string): Promise<boolean> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const parsed = await readJsonCapped(this.tokensPath(), TokenFileSchema);
      const index = parsed.tokens.findIndex(
        (record) =>
          record.tokenId === tokenId && record.workspaceId === workspaceId,
      );
      if (index < 0) return false;
      const record = parsed.tokens[index];
      if (record === undefined || record.revokedAt !== null) return false;
      const tokens = [...parsed.tokens];
      tokens[index] = { ...record, revokedAt: new Date().toISOString() };
      await writeJsonAtomic(this.tokensPath(), { version: 1, tokens });
      this.tokenCache = null;
      return true;
    });
  }

  /** Verify a raw bearer token; returns the principal or null (401 upstream). */
  async verifyToken(rawToken: string): Promise<TokenPrincipal | null> {
    if (!this.initialized) await this.init();
    const match = /^ci_([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/u.exec(rawToken);
    if (match === null) return null;
    const tokenId = match[1] ?? "";
    const secret = match[2] ?? "";
    const tokens = await this.loadTokensFresh();
    const record = tokens.find((entry) => entry.tokenId === tokenId);
    if (record === undefined || record.revokedAt !== null) return null;
    if (record.expiresAt !== null) {
      const expiresMs = Date.parse(record.expiresAt);
      // Unparseable expiry fails closed (hand-edited store defense).
      if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) return null;
    }
    const candidate = Buffer.from(sha256Hex(secret), "hex");
    const stored = Buffer.from(record.secretHash, "hex");
    if (
      candidate.length !== stored.length ||
      !timingSafeEqual(candidate, stored)
    ) {
      return null;
    }
    return {
      tokenId: record.tokenId,
      workspaceId: record.workspaceId,
      scopes: record.scopes as TokenScope[],
      expiresAt: record.expiresAt,
    };
  }

  // --- Repositories (fresh reads; mutations under lock) ---

  async listRepositories(workspaceId: string): Promise<RepositoryRecord[]> {
    if (!this.initialized) await this.init();
    const parsed = await readJsonCapped(
      this.repositoriesPath(),
      RepositoriesFileSchema,
    );
    return parsed.repositories.filter(
      (record) => record.workspaceId === workspaceId,
    );
  }

  async getRepository(
    workspaceId: string,
    id: string,
  ): Promise<RepositoryRecord | null> {
    const all = await this.listRepositories(workspaceId);
    return all.find((record) => record.id === id) ?? null;
  }

  async registerRepository(input: {
    workspaceId: string;
    canonicalPath: string;
    canonicalKey: string;
    gitRepositoryId: string;
    displayName: string;
  }): Promise<{ record: RepositoryRecord; created: boolean }> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const parsed = await readJsonCapped(
        this.repositoriesPath(),
        RepositoriesFileSchema,
      );
      const existing = parsed.repositories.find(
        (record) =>
          record.workspaceId === input.workspaceId &&
          record.canonicalKey === input.canonicalKey,
      );
      if (existing !== undefined) return { record: existing, created: false };
      if (parsed.repositories.length >= 10_000) {
        throw configError("Repository store is full.");
      }
      const record: RepositoryRecord = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        canonicalPath: input.canonicalPath,
        canonicalKey: input.canonicalKey,
        gitRepositoryId: input.gitRepositoryId,
        displayName: input.displayName,
        createdAt: new Date().toISOString(),
      };
      await writeJsonAtomic(this.repositoriesPath(), {
        version: 1,
        repositories: [...parsed.repositories, record],
      });
      return { record, created: true };
    });
  }

  // --- Runs (ADR-033 R-D/R-E/R-F): envelope records, index, events ---

  private async loadRunIndex(): Promise<RunIndexEntry[]> {
    const parsed = await readJsonCapped(this.runsIndexPath(), RunsIndexSchema);
    return parsed.entries;
  }

  private async saveRunIndex(entries: RunIndexEntry[]): Promise<void> {
    await writeJsonAtomic(this.runsIndexPath(), { version: 1, entries });
  }

  private async loadRunRecord(runId: string): Promise<RunRecord> {
    return readJsonCapped(this.runPath(runId), RunRecordSchema);
  }

  private async saveRunRecord(record: RunRecord): Promise<void> {
    await writeJsonAtomic(this.runPath(record.id), record);
  }

  private static indexEntryOf(record: RunRecord): RunIndexEntry {
    return {
      runId: record.id,
      workspaceId: record.workspaceId,
      apiRepositoryId: record.apiRepositoryId,
      status: record.status,
      createdAt: record.createdAt,
      idempotencyKeyHash: record.idempotencyKeyHash,
      requestHash: record.requestHash,
    };
  }

  /**
   * Atomic idempotent claim (R-D): under the store lock, an existing
   * (workspace, keyHash) returns the original run (hash match) or a
   * STORE_CONFLICT (hash mismatch); a new claim persists `queued`
   * before returning so the 202 response never precedes durability.
   */
  async createRunIdempotent(input: {
    workspaceId: string;
    apiRepositoryId: string;
    gitRepositoryId: string;
    base: string;
    head: string | null;
    worktree: boolean;
    comparison: "merge-base" | "direct";
    includeUntracked: boolean;
    requestHash: string;
    idempotencyKeyHash: string;
    effectiveScanConfig?: ScanConfig | null | undefined;
  }): Promise<{ record: RunRecord; created: boolean }> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const entries = await this.loadRunIndex();
      const existingEntry = entries.find(
        (entry) =>
          entry.workspaceId === input.workspaceId &&
          entry.idempotencyKeyHash === input.idempotencyKeyHash,
      );
      if (existingEntry !== undefined) {
        if (existingEntry.requestHash !== input.requestHash) {
          throw new ServerStoreError(
            "STORE_CONFLICT",
            "Idempotency key was already used with a different request.",
          );
        }
        const record = await this.loadRunRecord(existingEntry.runId);
        return { record, created: false };
      }
      if (entries.length >= 10_000) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "Run store is full.",
        );
      }
      const record: RunRecord = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        apiRepositoryId: input.apiRepositoryId,
        gitRepositoryId: input.gitRepositoryId,
        status: "queued",
        base: input.base,
        head: input.head,
        worktree: input.worktree,
        comparison: input.comparison,
        includeUntracked: input.includeUntracked,
        requestHash: input.requestHash,
        idempotencyKeyHash: input.idempotencyKeyHash,
        createdAt: new Date().toISOString(),
        startedAt: null,
        completedAt: null,
        analysisId: null,
        errorCode: null,
        partial: null,
        summary: null,
        ...(input.effectiveScanConfig !== undefined
          ? { effectiveScanConfig: input.effectiveScanConfig }
          : {}),
        nextEventSeq: 1,
        events: [],
      };
      await this.saveRunRecord(record);
      await this.saveRunIndex([
        ...entries,
        FileServerStore.indexEntryOf(record),
      ]);
      return { record, created: true };
    });
  }

  async getRun(
    workspaceId: string,
    runId: string,
  ): Promise<RunRecord | null> {
    // Defense in depth: run ids are server-generated UUIDs; anything else
    // (including traversal-shaped input from a future caller) is absent.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(runId)) {
      return null;
    }
    if (!this.initialized) await this.init();
    let stat;
    try {
      stat = await fs.stat(this.runPath(runId));
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") return null;
      throw corruptError();
    }
    if (!stat.isFile()) throw corruptError();
    const record = await this.loadRunRecord(runId);
    return record.workspaceId === workspaceId ? record : null;
  }

  /** Index entries for a workspace, newest first (stable tie-break by id). */
  async listRunIndex(workspaceId: string): Promise<RunIndexEntry[]> {
    if (!this.initialized) await this.init();
    const entries = await this.loadRunIndex();
    return entries
      .filter((entry) => entry.workspaceId === workspaceId)
      .sort((a, b) =>
        a.createdAt === b.createdAt
          ? a.runId.localeCompare(b.runId)
          : b.createdAt.localeCompare(a.createdAt),
      );
  }

  /**
   * Keyset-paginated run listing (ADR-035 A15/A16): createdAt desc,
   * runId desc tie-break; corrupt index entries are counted and
   * skipped. The cursor is a position, so a deleted anchor entry does
   * not strand the walk.
   */
  async listRunsPage(
    workspaceId: string,
    input: ListRunsPageInput,
  ): Promise<ListRunsPageResult> {
    if (!this.initialized) await this.init();
    const limit = Math.max(1, Math.min(input.limit, 1000));
    const entries = (await this.loadRunIndex())
      .filter(
        (entry) =>
          entry.workspaceId === workspaceId &&
          (input.status === undefined || entry.status === input.status) &&
          (input.repositoryId === undefined ||
            entry.apiRepositoryId === input.repositoryId),
      )
      .sort((a, b) =>
        a.createdAt === b.createdAt
          ? b.runId.localeCompare(a.runId)
          : b.createdAt.localeCompare(a.createdAt),
      );
    let start = 0;
    if (input.cursor !== undefined && input.cursor !== null) {
      const cursor = input.cursor;
      start = entries.findIndex(
        (entry) =>
          entry.createdAt < cursor.createdAt ||
          (entry.createdAt === cursor.createdAt &&
            entry.runId < cursor.runId),
      );
      if (start < 0) start = entries.length;
    }
    const runs: RunRecord[] = [];
    let corruptRunCount = 0;
    let last: ListRunsPageCursor | null = null;
    let index = start;
    while (runs.length < limit && index < entries.length) {
      const entry = entries[index];
      index += 1;
      if (entry === undefined) continue;
      try {
        const record = await this.loadRunRecord(entry.runId);
        if (record.workspaceId !== workspaceId) throw corruptError();
        if (input.status !== undefined && record.status !== input.status) {
          continue;
        }
        if (
          input.repositoryId !== undefined &&
          record.apiRepositoryId !== input.repositoryId
        ) {
          continue;
        }
        runs.push(record);
        last = { createdAt: record.createdAt, runId: record.id };
      } catch {
        corruptRunCount += 1;
      }
    }
    return {
      runs,
      nextCursor: last !== null && index < entries.length ? last : null,
      corruptRunCount,
    };
  }

  async transitionRun(
    workspaceId: string,
    runId: string,
    to: RunStatus,
    patch: RunTransitionPatch = {},
    fence?: LeaseFence,
  ): Promise<RunRecord> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.loadRunRecord(runId);
      if (record.workspaceId !== workspaceId) throw corruptError();
      if (
        fence !== undefined &&
        (record.claimedBy !== fence.claimedBy ||
          (record.fenceToken ?? 0) !== fence.fenceToken)
      ) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "Run lease fence no longer matches.",
        );
      }
      const allowed = RUN_TRANSITIONS[record.status] ?? [];
      if (!allowed.includes(to)) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          `Illegal run transition ${record.status} -> ${to}.`,
        );
      }
      const next: RunRecord = { ...record, ...patch, status: to };
      await this.saveRunRecord(next);
      const entries = await this.loadRunIndex();
      await this.saveRunIndex(
        entries.map((entry) =>
          entry.runId === runId
            ? { ...entry, status: to }
            : entry,
        ),
      );
      return next;
    });
  }

  private async syncRunIndexStatus(
    runId: string,
    status: RunStatus,
  ): Promise<void> {
    const entries = await this.loadRunIndex();
    await this.saveRunIndex(
      entries.map((entry) =>
        entry.runId === runId ? { ...entry, status } : entry,
      ),
    );
  }

  /**
   * Worker claim (ADR-035 A2/A6): queued → running with a fresh fence
   * and lease. Returns null when the run is absent, foreign-workspace,
   * or no longer queued — the CAS that makes duplicate job delivery
   * harmless.
   */
  async claimRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<RunRecord | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.getRun(workspaceId, runId);
      if (record === null || record.status !== "queued") return null;
      const next: RunRecord = {
        ...record,
        status: "running",
        claimedBy,
        leaseExpiresAt,
        fenceToken: (record.fenceToken ?? 0) + 1,
        attempts: (record.attempts ?? 0) + 1,
        startedAt: record.startedAt ?? new Date().toISOString(),
      };
      await this.saveRunRecord(next);
      await this.syncRunIndexStatus(runId, "running");
      return next;
    });
  }

  /** Fenced lease renewal; a stale fence can never extend a lease. */
  async heartbeatRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    if (!UUID_SHAPE.test(runId)) return false;
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.getRun(workspaceId, runId);
      if (
        record === null ||
        record.status !== "running" ||
        record.claimedBy !== claimedBy ||
        (record.fenceToken ?? 0) !== fenceToken
      ) {
        return false;
      }
      await this.saveRunRecord({ ...record, leaseExpiresAt });
      return true;
    });
  }

  /**
   * Privileged lease expiry resolution (ADR-035 A16): clears the
   * claim, increments the fence, and requeues the run — or fails it
   * terminally (dead-letter) once the attempt cap is exhausted.
   */
  async requeueExpiredRun(
    workspaceId: string,
    runId: string,
    now: string,
  ): Promise<RunRecord | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.getRun(workspaceId, runId);
      if (record === null || record.status !== "running") return null;
      const leaseMs =
        record.leaseExpiresAt === undefined || record.leaseExpiresAt === null
          ? Number.NaN
          : Date.parse(record.leaseExpiresAt);
      const nowMs = Date.parse(now);
      if (!Number.isFinite(leaseMs) || !Number.isFinite(nowMs) || leaseMs > nowMs) {
        return null;
      }
      const fenceToken = (record.fenceToken ?? 0) + 1;
      if ((record.attempts ?? 0) >= 3) {
        const events = [
          ...record.events,
          {
            seq: record.nextEventSeq,
            runId: record.id,
            type: "error" as const,
            timestamp: now,
            code: "dead-letter",
          },
        ].slice(-MAX_RETAINED_EVENTS);
        const failed: RunRecord = {
          ...record,
          status: "failed",
          errorCode: "dead-letter",
          deadLetterAt: now,
          completedAt: now,
          claimedBy: null,
          leaseExpiresAt: null,
          fenceToken,
          events,
          nextEventSeq: record.nextEventSeq + 1,
        };
        await this.saveRunRecord(failed);
        await this.syncRunIndexStatus(runId, "failed");
        return failed;
      }
      const requeued: RunRecord = {
        ...record,
        status: "queued",
        claimedBy: null,
        leaseExpiresAt: null,
        fenceToken,
        startedAt: null,
      };
      await this.saveRunRecord(requeued);
      await this.syncRunIndexStatus(runId, "queued");
      return requeued;
    });
  }

  /**
   * Append a retained SSE event (persist-before-broadcast, R-E): the
   * record is saved before the caller emits to clients. Retention is
   * bounded by count and approximate bytes; `nextEventSeq` is persisted
   * separately so trimming never reuses sequence numbers.
   */
  async appendEvent(
    workspaceId: string,
    runId: string,
    event: {
      type: SseEventRecord["type"];
      stage?: string;
      stageIndex?: number;
      stageCount?: number;
      code?: string;
    },
    fence?: LeaseFence | "system",
  ): Promise<SseEventRecord> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.loadRunRecord(runId);
      if (record.workspaceId !== workspaceId) throw corruptError();
      if (
        fence !== undefined &&
        fence !== "system" &&
        (record.claimedBy !== fence.claimedBy ||
          (record.fenceToken ?? 0) !== fence.fenceToken)
      ) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "Run lease fence no longer matches.",
        );
      }
      const stored: SseEventRecord = {
        seq: record.nextEventSeq,
        runId: record.id,
        type: event.type,
        timestamp: new Date().toISOString(),
        ...(event.stage !== undefined ? { stage: event.stage } : {}),
        ...(event.stageIndex !== undefined
          ? { stageIndex: event.stageIndex }
          : {}),
        ...(event.stageCount !== undefined
          ? { stageCount: event.stageCount }
          : {}),
        ...(event.code !== undefined ? { code: event.code } : {}),
      };
      const events = [...record.events, stored];
      let bytes = events.reduce(
        (sum, entry) => sum + JSON.stringify(entry).length,
        0,
      );
      while (
        events.length > MAX_RETAINED_EVENTS ||
        bytes > MAX_RETAINED_EVENT_BYTES
      ) {
        const dropped = events.shift();
        if (dropped === undefined) break;
        bytes -= JSON.stringify(dropped).length;
      }
      await this.saveRunRecord({
        ...record,
        events,
        nextEventSeq: record.nextEventSeq + 1,
      });
      return stored;
    });
  }

  /**
   * Retained events after `afterSeq` (ADR-035 A1 SSE polling). Absent
   * or foreign-workspace runs read as an empty page; callers gate on
   * run existence separately.
   */
  async listRunEvents(
    workspaceId: string,
    runId: string,
    afterSeq: number,
  ): Promise<SseEventRecord[]> {
    const record = await this.getRun(workspaceId, runId);
    if (record === null) return [];
    return record.events.filter((event) => event.seq > afterSeq);
  }

  /** Report pair via the artifact store (ADR-035 R-B facade). */
  async saveReports(
    runId: string,
    impactJson: string,
    changeJson: string,
    fence?: LeaseFence,
  ): Promise<void> {
    if (!this.initialized) await this.init();
    if (fence !== undefined) {
      // H2 review: fence check + artifact write under the store lock,
      // so a concurrent claim/fence bump cannot interleave.
      await withStoreLock(this.dir, async () => {
        const record = await this.loadRunRecord(runId);
        if (
          record.claimedBy !== fence.claimedBy ||
          (record.fenceToken ?? 0) !== fence.fenceToken
        ) {
          throw new ServerStoreError(
            "STORE_CONFLICT",
            "Run lease fence no longer matches.",
          );
        }
        await this.artifacts.saveReports(runId, impactJson, changeJson);
      });
      return;
    }
    await this.artifacts.saveReports(runId, impactJson, changeJson);
  }

  /** Cancellation flag (ADR-035 A6); see ServerStore docs. */
  async requestCancellation(
    workspaceId: string,
    runId: string,
  ): Promise<boolean> {
    if (!UUID_SHAPE.test(runId)) return false;
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const record = await this.getRun(workspaceId, runId);
      if (record === null) return false;
      if (
        (record.status !== "queued" && record.status !== "running") ||
        (record.cancelRequestedAt !== undefined &&
          record.cancelRequestedAt !== null)
      ) {
        return false;
      }
      await this.saveRunRecord({
        ...record,
        cancelRequestedAt: new Date().toISOString(),
      });
      return true;
    });
  }

  async loadReportText(
    runId: string,
    kind: "impact" | "change",
  ): Promise<string | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    return this.artifacts.loadReportText(runId, kind);
  }

  // --- GitHub webhook inbox + bindings (ADR-034 R-H/R-I/R-K) ---

  private async loadGitHubDeliveries(): Promise<GitHubDeliveryRecord[]> {
    const parsed = await readJsonCapped(
      this.githubDeliveriesPath(),
      GitHubDeliveriesFileSchema,
      MAX_GITHUB_FILE_BYTES,
    );
    return parsed.records;
  }

  private async loadGitHubBindings(): Promise<GitHubBinding[]> {
    const parsed = await readJsonCapped(
      this.githubBindingsPath(),
      GitHubBindingsFileSchema,
      MAX_GITHUB_FILE_BYTES,
    );
    return parsed.bindings;
  }

  /**
   * Durable delivery acceptance: the deliveryId claim is atomic under the
   * store lock, so concurrent duplicates cannot double-enqueue.
   */
  async recordGitHubDelivery(
    input: NewGitHubDelivery,
  ): Promise<{ record: GitHubDeliveryRecord; deduplicated: boolean; requeued: boolean }> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const loaded = await this.loadGitHubDeliveries();
      // In-band retention prune (review F1): aged terminal records are
      // dropped under the same lock before append so the inbox cannot
      // grow past its cap through long-lived terminal residue.
      const nowMs = Date.now();
      const pruned = loaded.filter((r) => {
        // Held records also age out under retention (closed-draft
        // lifecycle events supersede them at acceptance; this bounds
        // any residual leak).
        const terminal =
          r.state === "completed" ||
          r.state === "failed" ||
          r.state === "superseded" ||
          r.state === "held";
        if (!terminal) return true;
        const updatedMs = Date.parse(r.updatedAt);
        return !(
          Number.isFinite(updatedMs) &&
          nowMs - updatedMs > GITHUB_DELIVERY_RETENTION_MS
        );
      });
      // A6 supersede-on-acceptance: a newer delivery for the same PR
      // supersedes any still-held draft record (held records are never
      // claimed by the dispatcher, so without this they leak forever).
      const nowIso = new Date().toISOString();
      const records = pruned.map((r) =>
        r.state === "held" &&
        r.workspaceId === input.workspaceId &&
        r.repositoryId === input.repositoryId &&
        r.pullNumber === input.pullNumber &&
        r.deliveryId !== input.deliveryId
          ? { ...r, state: "superseded" as const, updatedAt: nowIso }
          : r,
      );
      const existing = records.find(
        (r) =>
          r.deliveryId === input.deliveryId &&
          r.workspaceId === input.workspaceId,
      );
      if (existing !== undefined) {
        const terminalCodes = new Set([
          "config-conflict",
          "store-full",
          "STORE_TOO_LARGE",
          "STORE_CONFLICT",
        ]);
        if (
          existing.state === "failed" &&
          existing.attempts < MAX_GITHUB_ATTEMPTS &&
          !terminalCodes.has(existing.lastErrorCode ?? "")
        ) {
          // ADR-034 A7: redelivery of a retryable failed record requeues
          // it; publication progress resets so the new run publishes fresh.
          const requeuedRecord: GitHubDeliveryRecord = {
            ...existing,
            state: "queued",
            outcome: null,
            publishedAt: null,
            publishAttempts: 0,
            annotationsSent: 0,
            claimedBy: null,
            leaseExpiresAt: null,
            fenceToken: (existing.fenceToken ?? 0) + 1,
            updatedAt: new Date().toISOString(),
          };
          await writeJsonAtomic(this.githubDeliveriesPath(), {
            version: 1,
            records: records.map((r) =>
              r.deliveryId === existing.deliveryId ? requeuedRecord : r,
            ),
          });
          return { record: requeuedRecord, deduplicated: true, requeued: true };
        }
        if (records.length !== loaded.length) {
          await writeJsonAtomic(this.githubDeliveriesPath(), {
            version: 1,
            records,
          });
        }
        return { record: existing, deduplicated: true, requeued: false };
      }
      if (records.length >= MAX_GITHUB_DELIVERIES) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "GitHub delivery inbox is full.",
        );
      }
      const now = new Date().toISOString();
      const record: GitHubDeliveryRecord = {
        deliveryId: input.deliveryId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        pullNumber: input.pullNumber,
        action: input.action,
        draft: input.draft,
        baseSha: input.baseSha,
        headSha: input.headSha,
        baseRepositoryId: input.baseRepositoryId,
        headRepositoryId: input.headRepositoryId,
        state: input.draft ? "held" : "queued",
        attempts: 0,
        lastErrorCode: null,
        runId: null,
        semanticKey: null,
        effectiveConfig: input.effectiveConfig ?? null,
        outcome: null,
        checkRunId: null,
        commentId: null,
        publishedAt: null,
        publishAttempts: 0,
        annotationsSent: 0,
        receivedAt: now,
        updatedAt: now,
      };
      await writeJsonAtomic(this.githubDeliveriesPath(), {
        version: 1,
        records: [
          ...records,
          parseStoreWrite(GitHubDeliveryRecordSchema, record),
        ],
      });
      return { record, deduplicated: false, requeued: false };
    });
  }

  async getGitHubDelivery(
    deliveryId: string,
    workspaceId?: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    const records = await this.loadGitHubDeliveries();
    return (
      records.find(
        (r) =>
          r.deliveryId === deliveryId &&
          (workspaceId === undefined || r.workspaceId === workspaceId),
      ) ?? null
    );
  }

  async listGitHubDeliveries(
    states?: readonly GitHubDeliveryState[],
    limit = 100,
  ): Promise<GitHubDeliveryRecord[]> {
    if (!this.initialized) await this.init();
    const records = await this.loadGitHubDeliveries();
    return records
      .filter((r) => states === undefined || states.includes(r.state))
      .sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0))
      .slice(0, Math.max(1, Math.min(limit, 1000)));
  }

  /**
   * Lifecycle supersede (closed PR): held drafts and still-queued
   * deliveries for the PR become superseded without analysis.
   */
  async supersedeOpenDeliveriesForPull(
    workspaceId: string,
    repositoryId: number,
    pullNumber: number,
    headSha?: string,
  ): Promise<number> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const nowIso = new Date().toISOString();
      let count = 0;
      const next = records.map((r) => {
        if (
          r.workspaceId === workspaceId &&
          r.repositoryId === repositoryId &&
          r.pullNumber === pullNumber &&
          (headSha === undefined || r.headSha.toLowerCase() === headSha.toLowerCase()) &&
          (r.state === "held" || r.state === "queued")
        ) {
          count += 1;
          return { ...r, state: "superseded" as const, updatedAt: nowIso };
        }
        return r;
      });
      if (count > 0) {
        await writeJsonAtomic(this.githubDeliveriesPath(), {
          version: 1,
          records: next,
        });
      }
      return count;
    });
  }

  /** Deliveries whose publication has not finished (P7-4 sweep). */
  async listUnpublishedGitHubDeliveries(
    limit = 20,
  ): Promise<GitHubDeliveryRecord[]> {
    if (!this.initialized) await this.init();
    const records = await this.loadGitHubDeliveries();
    return records
      .filter(
        (r) =>
          (r.state === "completed" || r.state === "failed") &&
          r.outcome !== null &&
          r.outcome !== undefined &&
          (r.publishedAt === null || r.publishedAt === undefined) &&
          (r.publishAttempts ?? 0) < MAX_GITHUB_ATTEMPTS,
      )
      .sort((a, b) =>
        a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0,
      )
      .slice(0, Math.max(1, Math.min(limit, 1000)));
  }

  async updateGitHubDelivery(
    deliveryId: string,
    patch: {
      state?: GitHubDeliveryState | undefined;
      attempts?: number | undefined;
      lastErrorCode?: string | null | undefined;
      runId?: string | null | undefined;
      semanticKey?: string | null | undefined;
      effectiveConfig?: GitHubEffectiveConfigRecord | null | undefined;
      outcome?:
        | {
            kind: "completed" | "unsupported" | "failed";
            reason: string | null;
            conclusion: "success" | "failure" | "neutral" | null;
          }
        | null
        | undefined;
      checkRunId?: number | null | undefined;
      commentId?: number | null | undefined;
      publishedAt?: string | null | undefined;
      publishAttempts?: number | undefined;
      annotationsSent?: number | undefined;
      headSha?: string | undefined;
      baseSha?: string | undefined;
      draft?: boolean | undefined;
      nextRetryAt?: string | null | undefined;
    },
    fence?: LeaseFence,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const index = records.findIndex((r) => r.deliveryId === deliveryId);
      if (index < 0) return null;
      const current = records[index] as GitHubDeliveryRecord;
      if (
        fence !== undefined &&
        (current.claimedBy !== fence.claimedBy ||
          (current.fenceToken ?? 0) !== fence.fenceToken)
      ) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "GitHub delivery lease fence no longer matches.",
        );
      }
      if (
        patch.state !== undefined &&
        patch.state !== current.state &&
        !GITHUB_DELIVERY_TRANSITIONS[current.state].includes(patch.state)
      ) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "GitHub delivery state transition is not allowed.",
        );
      }
      const next: GitHubDeliveryRecord = {
        ...current,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(patch.lastErrorCode !== undefined
          ? { lastErrorCode: patch.lastErrorCode }
          : {}),
        ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
        ...(patch.semanticKey !== undefined
          ? { semanticKey: patch.semanticKey }
          : {}),
        ...(patch.effectiveConfig !== undefined
          ? { effectiveConfig: patch.effectiveConfig }
          : {}),
        ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}),
        ...(patch.checkRunId !== undefined
          ? { checkRunId: patch.checkRunId }
          : {}),
        ...(patch.commentId !== undefined
          ? { commentId: patch.commentId }
          : {}),
        ...(patch.publishedAt !== undefined
          ? { publishedAt: patch.publishedAt }
          : {}),
        ...(patch.publishAttempts !== undefined
          ? { publishAttempts: patch.publishAttempts }
          : {}),
        ...(patch.annotationsSent !== undefined
          ? { annotationsSent: patch.annotationsSent }
          : {}),
        ...(patch.headSha !== undefined ? { headSha: patch.headSha } : {}),
        ...(patch.baseSha !== undefined ? { baseSha: patch.baseSha } : {}),
        ...(patch.draft !== undefined ? { draft: patch.draft } : {}),
        ...(patch.nextRetryAt !== undefined
          ? { nextRetryAt: patch.nextRetryAt }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      const nextRecords = [...records];
      nextRecords[index] = parseStoreWrite(GitHubDeliveryRecordSchema, next);
      await writeJsonAtomic(this.githubDeliveriesPath(), {
        version: 1,
        records: nextRecords,
      });
      return next;
    });
  }

  /**
   * Worker claim (ADR-035 A2/A16): eligible (queued or
   * waiting-for-mirror) → processing with a fresh fence and lease.
   * Same-state patches elsewhere never constitute a claim.
   */
  async claimDelivery(
    deliveryId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const index = records.findIndex((r) => r.deliveryId === deliveryId);
      if (index < 0) return null;
      const current = records[index] as GitHubDeliveryRecord;
      if (current.state !== "queued") {
        return null;
      }
      const next: GitHubDeliveryRecord = {
        ...current,
        state: "processing",
        attempts: current.attempts + 1,
        claimedBy,
        leaseExpiresAt,
        fenceToken: (current.fenceToken ?? 0) + 1,
        updatedAt: new Date().toISOString(),
      };
      const nextRecords = [...records];
      nextRecords[index] = parseStoreWrite(GitHubDeliveryRecordSchema, next);
      await writeJsonAtomic(this.githubDeliveriesPath(), {
        version: 1,
        records: nextRecords,
      });
      return next;
    });
  }

  /** Fenced delivery lease renewal (ADR-035 A16). */
  async heartbeatDelivery(
    deliveryId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const index = records.findIndex((r) => r.deliveryId === deliveryId);
      if (index < 0) return false;
      const current = records[index] as GitHubDeliveryRecord;
      if (
        current.state !== "processing" ||
        current.claimedBy !== claimedBy ||
        (current.fenceToken ?? 0) !== fenceToken
      ) {
        return false;
      }
      const next: GitHubDeliveryRecord = {
        ...current,
        leaseExpiresAt,
        updatedAt: new Date().toISOString(),
      };
      const nextRecords = [...records];
      nextRecords[index] = parseStoreWrite(GitHubDeliveryRecordSchema, next);
      await writeJsonAtomic(this.githubDeliveriesPath(), {
        version: 1,
        records: nextRecords,
      });
      return true;
    });
  }

  /**
   * Privileged delivery lease expiry (ADR-035 A16): requeue to queued
   * with a fresh fence, or fail terminally at the attempt cap.
   */
  async requeueExpiredDelivery(
    deliveryId: string,
    now: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const index = records.findIndex((r) => r.deliveryId === deliveryId);
      if (index < 0) return null;
      const current = records[index] as GitHubDeliveryRecord;
      if (current.state !== "processing") return null;
      const leaseMs =
        current.leaseExpiresAt === undefined || current.leaseExpiresAt === null
          ? Number.NaN
          : Date.parse(current.leaseExpiresAt);
      const nowMs = Date.parse(now);
      if (!Number.isFinite(leaseMs) || !Number.isFinite(nowMs) || leaseMs > nowMs) {
        return null;
      }
      const exhausted = current.attempts >= MAX_GITHUB_ATTEMPTS;
      const next: GitHubDeliveryRecord = {
        ...current,
        state: exhausted ? "failed" : "queued",
        ...(exhausted ? { lastErrorCode: "interrupted-exhausted" } : {}),
        claimedBy: null,
        leaseExpiresAt: null,
        fenceToken: (current.fenceToken ?? 0) + 1,
        updatedAt: now,
      };
      const nextRecords = [...records];
      nextRecords[index] = parseStoreWrite(GitHubDeliveryRecordSchema, next);
      await writeJsonAtomic(this.githubDeliveriesPath(), {
        version: 1,
        records: nextRecords,
      });
      return next;
    });
  }

  /**
   * Startup recovery (ADR-034 A7): processing → queued (attempts+1,
   * never terminal for mere interruption); completed/failed records
   * older than the retention window are pruned.
   */
  async recoverGitHubDeliveries(): Promise<{ recovered: number; pruned: number; exhausted: number }> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const records = await this.loadGitHubDeliveries();
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      let recovered = 0;
      let pruned = 0;
      let exhausted = 0;
      const kept: GitHubDeliveryRecord[] = [];
      for (const record of records) {
        const updatedMs = Date.parse(record.updatedAt);
        if (
          (record.state === "completed" ||
            record.state === "failed" ||
            record.state === "superseded" ||
            record.state === "held") &&
          Number.isFinite(updatedMs) &&
          now - updatedMs > GITHUB_DELIVERY_RETENTION_MS
        ) {
          pruned += 1;
          continue;
        }
        if (record.state === "processing") {
          if (record.attempts >= MAX_GITHUB_ATTEMPTS) {
            exhausted += 1;
            kept.push({
              ...record,
              state: "failed",
              lastErrorCode: "interrupted-exhausted",
              updatedAt: nowIso,
            });
            continue;
          }
          recovered += 1;
          // Attempts increment at claim time only (dispatcher), so
          // crash-recovery requeue does not double-count toward the cap.
          kept.push({
            ...record,
            state: "queued",
            updatedAt: nowIso,
          });
          continue;
        }
        kept.push(record);
      }
      if (recovered > 0 || pruned > 0 || exhausted > 0) {
        await writeJsonAtomic(this.githubDeliveriesPath(), {
          version: 1,
          records: kept,
        });
      }
      return { recovered, pruned, exhausted };
    });
  }

  async putGitHubBinding(input: {
    workspaceId: string;
    githubRepositoryId: number;
    apiRepositoryId: string;
  }): Promise<GitHubBinding> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const bindings = await this.loadGitHubBindings();
      const rest = bindings.filter(
        (b) =>
          !(
            b.workspaceId === input.workspaceId &&
            b.githubRepositoryId === input.githubRepositoryId
          ),
      );
      if (rest.length >= MAX_GITHUB_DELIVERIES) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "GitHub binding directory is full.",
        );
      }
      const binding: GitHubBinding = {
        githubRepositoryId: input.githubRepositoryId,
        apiRepositoryId: input.apiRepositoryId,
        workspaceId: input.workspaceId,
        createdAt: new Date().toISOString(),
      };
      await writeJsonAtomic(this.githubBindingsPath(), {
        version: 1,
        bindings: [...rest, parseStoreWrite(GitHubBindingSchema, binding)],
      });
      return binding;
    });
  }

  async listGitHubBindings(workspaceId: string): Promise<GitHubBinding[]> {
    if (!this.initialized) await this.init();
    const bindings = await this.loadGitHubBindings();
    return bindings.filter((b) => b.workspaceId === workspaceId);
  }

  async getGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<GitHubBinding | null> {
    if (!this.initialized) await this.init();
    const bindings = await this.loadGitHubBindings();
    return (
      bindings.find(
        (b) =>
          b.workspaceId === workspaceId &&
          b.githubRepositoryId === githubRepositoryId,
      ) ?? null
    );
  }

  async deleteGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<boolean> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const bindings = await this.loadGitHubBindings();
      const rest = bindings.filter(
        (b) =>
          !(
            b.workspaceId === workspaceId &&
            b.githubRepositoryId === githubRepositoryId
          ),
      );
      if (rest.length === bindings.length) return false;
      await writeJsonAtomic(this.githubBindingsPath(), {
        version: 1,
        bindings: rest,
      });
      return true;
    });
  }

  /**
   * Startup recovery (R-F): queued/running runs become failed with
   * `interrupted` (never silently re-run — WORKING_TREE trees may have
   * changed). Corrupt single records are skipped and counted.
   */
  async recoverInterruptedRuns(
    workspaceId: string,
  ): Promise<{ recovered: number; corrupt: number }> {
    if (!this.initialized) await this.init();
    return withStoreLock(this.dir, async () => {
      const entries = await this.loadRunIndex();
      let recovered = 0;
      let corrupt = 0;
      let indexResynced = false;
      const nextEntries = [...entries];
      // Adopt orphan records (crash between record save and index save
      // in createRunIdempotent): re-index loadable records so the
      // idempotency claim and recovery below see them.
      const indexedIds = new Set(nextEntries.map((entry) => entry.runId));
      const runsDir = path.join(this.dir, "runs");
      const files = await fs.readdir(runsDir).catch(() => [] as string[]);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const runId = file.slice(0, -".json".length);
        if (indexedIds.has(runId)) continue;
        try {
          const orphan = await this.loadRunRecord(runId);
          if (orphan.workspaceId === workspaceId) {
            nextEntries.push(FileServerStore.indexEntryOf(orphan));
            indexResynced = true;
          }
        } catch {
          corrupt += 1;
        }
      }
      for (let index = 0; index < nextEntries.length; index += 1) {
        const entry = nextEntries[index];
        if (
          entry === undefined ||
          entry.workspaceId !== workspaceId ||
          (entry.status !== "queued" && entry.status !== "running")
        ) {
          continue;
        }
        let record: RunRecord;
        try {
          record = await this.loadRunRecord(entry.runId);
        } catch {
          corrupt += 1;
          continue;
        }
        // Index/record divergence (crash between the two renames): the
        // record's own status is authoritative — never overwrite a
        // terminal record; re-sync the index from it instead.
        if (record.status !== "queued" && record.status !== "running") {
          if (nextEntries[index]?.status !== record.status) {
            nextEntries[index] = {
              ...entry,
              status: record.status,
            } as RunIndexEntry;
            indexResynced = true;
          }
          continue;
        }
        const now = new Date().toISOString();
        const failed: RunRecord = {
          ...record,
          status: "failed",
          errorCode: "interrupted",
          completedAt: now,
          events: [
            ...record.events,
            {
              seq: record.nextEventSeq,
              runId: record.id,
              type: "error" as const,
              timestamp: now,
              code: "interrupted",
            },
          ].slice(-MAX_RETAINED_EVENTS),
          nextEventSeq: record.nextEventSeq + 1,
        };
        await this.saveRunRecord(failed);
        nextEntries[index] = { ...entry, status: "failed" };
        recovered += 1;
      }
      if (recovered > 0 || indexResynced) {
        await this.saveRunIndex(nextEntries);
      }
      return { recovered, corrupt };
    });
  }
}
