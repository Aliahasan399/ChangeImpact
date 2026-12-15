import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOKEN_SCOPES, type TokenScope } from "@changeimpact/core/api";
import { z } from "zod";

/**
 * Local file-backed server store (ADR-033 §1/R-B/R-F): shared by the API
 * and the CLI token commands. Single-process adapter — mutations are
 * serialized by an in-directory lock; reads are stat-capped; writes are
 * atomic temp+rename. Phase 8 replaces this behind the same interfaces.
 */

export class ServerStoreError extends Error {
  readonly code: "STORE_CONFIG" | "STORE_CORRUPT" | "STORE_IO" | "STORE_LOCK_TIMEOUT";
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
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      if (await lockIsStale(lockPath)) {
        const trash = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          await fs.rename(lockPath, trash);
          await fs.unlink(trash).catch(() => undefined);
        } catch {
          // Lost the steal race; loop re-evaluates.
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
  const dir = path.dirname(file);
  await ensureDir(dir);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(temp, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (process.platform !== "win32") {
      await fs.chmod(temp, 0o600).catch(() => undefined);
      await assertPosixModes(dir, temp);
    }
    await fs.rename(temp, file);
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
): Promise<T> {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    throw corruptError();
  }
  if (!stat.isFile() || stat.size > MAX_METADATA_BYTES) throw corruptError();
  const bytes = await fs.readFile(file).catch(() => {
    throw corruptError();
  });
  if (bytes.length > MAX_METADATA_BYTES) throw corruptError();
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

const TokenRecordSchema = z.strictObject({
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

const RepositoryRecordSchema = z.strictObject({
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

const ServerMetaSchema = z.strictObject({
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

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export class FileServerStore {
  readonly dir: string;
  private initialized = false;
  private tokenCache: {
    mtimeMs: number;
    size: number;
    tokens: TokenRecord[];
  } | null = null;

  constructor(dir: string) {
    this.dir = dir;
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
    return readJsonCapped(file, schema);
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
}
