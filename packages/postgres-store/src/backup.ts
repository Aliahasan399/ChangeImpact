import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  promises as fs,
} from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { ServerStoreError } from "@changeimpact/server-store";

/**
 * Consistent backup/restore for PostgreSQL-backed server mode (ADR-035 R-I/A22).
 *
 * Backup = pg_dump custom-format snapshot + artifact-tree copy + manifest
 * (versions, migration names, table counts, artifact hashes). The manifest
 * contains no connection strings, credentials, or absolute host paths.
 * Writers (api/worker) must be stopped by the operator for a consistent
 * artifact+DB snapshot; the manifest and dump are NOT encrypted here —
 * operators encrypt backups at rest (docs/BACKUP_RESTORE.md).
 *
 * Restore verifies every backup hash first, refuses a non-empty target
 * database or artifact directory, applies the dump to the NEW database with
 * pg_restore --single-transaction, stages/copies artifacts into a sibling
 * temporary directory, re-queries counts/migrations/artifact references, and
 * publishes the verified artifact directory atomically at the end.
 */

export const BACKUP_SCHEMA_VERSION = "changeimpact-backup@1";
export const BACKUP_TOOL_VERSION = "1.0.0";

const TABLE_NAMES = [
  "server_meta",
  "token_records",
  "repository_records",
  "analysis_runs",
  "run_events",
  "artifact_records",
  "github_deliveries",
  "github_bindings",
  "publication_claims",
  "audit_events",
  "outbox_events",
] as const;

export interface BackupArtifactEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ServerBackupManifest {
  readonly schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  readonly toolVersion: string;
  readonly createdAt: string;
  readonly postgresServerVersion: string;
  readonly migrations: readonly string[];
  /** Row counts for the schema tables present in the backed-up schema. */
  readonly tableCounts: Readonly<Record<string, number>>;
  readonly artifactRecords: number;
  readonly dump: {
    readonly file: "database.dump";
    readonly format: "pg_dump-custom";
    readonly bytes: number;
    readonly sha256: string;
  };
  readonly artifacts: readonly BackupArtifactEntry[];
}

export interface CreateServerBackupOptions {
  readonly databaseUrl: string;
  readonly artifactsDir: string;
  readonly outputDir: string;
  /** Override pg_dump executable (also CHANGEIMPACT_PG_DUMP). */
  readonly pgDumpCommand?: string;
  /** Test seam for deterministic manifest timestamps. */
  readonly now?: Date;
}

export interface RestoreServerBackupOptions {
  readonly backupDir: string;
  readonly targetDatabaseUrl: string;
  readonly targetArtifactsDir: string;
  /** Override pg_restore executable (also CHANGEIMPACT_PG_RESTORE). */
  readonly pgRestoreCommand?: string;
}

export interface RestoreServerBackupResult {
  readonly ok: true;
  readonly schemaVersion: typeof BACKUP_SCHEMA_VERSION;
  readonly migrations: number;
  readonly tables: number;
  readonly tableRows: number;
  readonly artifactRecords: number;
  readonly artifacts: number;
}

const HEX64 = /^[0-9a-f]{64}$/u;

function storeError(
  code: ServerStoreError["code"],
  message: string,
): ServerStoreError {
  return new ServerStoreError(code, message);
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function hashFile(filePath: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback();
    },
  });
  await pipeline(createReadStream(filePath), meter);
  return { bytes, sha256: hash.digest("hex") };
}

async function copyAndHash(
  sourcePath: string,
  destinationPath: string,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(
    createReadStream(sourcePath),
    meter,
    createWriteStream(destinationPath, { mode: 0o600 }),
  );
  return { bytes, sha256: hash.digest("hex") };
}

function quoteForCmd(value: string): string {
  // Batch wrappers are only a test seam (production pg_dump/pg_restore are
  // executables), but they must still work when paths contain spaces. cmd.exe
  // expands %VAR% even inside quotes and cmd does not use backslash escapes;
  // reject characters that cannot be passed safely rather than corrupting
  // credentials or paths.
  if (/["%\r\n\0]/u.test(value)) {
    throw storeError(
      "STORE_CONFIG",
      "Batch tool path or arguments contain unsupported characters.",
    );
  }
  return `"${value}"`;
}

function runPgTool(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  failureMessage: string,
): void {
  const windows = process.platform === "win32";
  const batch = windows && /\.(cmd|bat)$/iu.test(command);
  let batchCommandLine: string | undefined;
  if (batch) {
    if (/["%\r\n\0]/u.test(command)) {
      throw storeError(
        "STORE_CONFIG",
        "Batch tool path contains unsupported characters.",
      );
    }
    // cmd /s /c strips one outer pair of quotes; keep the executable quoted
    // inside that pair so paths containing spaces execute correctly.
    batchCommandLine = `""${command}" ${args
      .map((value) => quoteForCmd(value))
      .join(" ")}"`;
  }
  const result =
    batchCommandLine !== undefined
      ? spawnSync(
          process.env["ComSpec"] ?? "cmd.exe",
          ["/d", "/s", "/c", batchCommandLine],
          {
            env,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
            windowsVerbatimArguments: true,
          },
        )
      : spawnSync(command, [...args], {
          env,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
  if (result.error !== undefined) {
    throw storeError("STORE_IO", `${failureMessage} (tool unavailable).`);
  }
  if (result.status !== 0) {
    // Never include raw tool stderr or the connection URL: pg errors can
    // echo connection details. Exit status is enough for operators.
    throw storeError("STORE_IO", `${failureMessage} (exit ${String(result.status)}).`);
  }
}

function splitDatabaseUrl(databaseUrl: string): {
  safeUrl: string;
  password: string | undefined;
} {
  try {
    const url = new URL(databaseUrl);
    let password: string | undefined;
    if (url.password.length > 0) {
      try {
        password = decodeURIComponent(url.password);
      } catch {
        password = url.password;
      }
      url.password = "";
    }
    return { safeUrl: url.toString(), password };
  } catch {
    throw storeError("STORE_CONFIG", "A valid PostgreSQL connection URL is required.");
  }
}

async function requireDirectory(directory: string, label: string): Promise<void> {
  const stat = await fs.stat(directory).catch(() => null);
  if (stat === null || !stat.isDirectory()) {
    throw storeError("STORE_CONFIG", `${label} is not an existing directory.`);
  }
}

async function assertEmptyOrMissingDir(
  directory: string,
  label: string,
): Promise<boolean> {
  const stat = await fs.lstat(directory).catch(() => null);
  if (stat === null) return false;
  if (stat.isSymbolicLink()) {
    throw storeError("STORE_CONFLICT", `${label} must not be a symbolic link.`);
  }
  if (!stat.isDirectory()) {
    throw storeError("STORE_CONFLICT", `${label} exists and is not a directory.`);
  }
  const entries = await fs.readdir(directory);
  if (entries.length > 0) {
    throw storeError("STORE_CONFLICT", `${label} must be absent or empty.`);
  }
  return true;
}

/**
 * Resolve the real path of a path that may not exist yet: resolve the nearest
 * existing ancestor, then append the remaining segments. Used to reject
 * symlinked aliases that would place a backup/restore target inside another
 * protected tree.
 */
async function resolveRealPathForNew(target: string): Promise<string> {
  const suffix: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return path.join(real, ...suffix.reverse());
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "ENOENT") throw storeError("STORE_CONFIG", "Could not resolve target path.");
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideOrEqual(candidate: string, parent: string): boolean {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return candidate === parent || candidate.startsWith(prefix);
}

interface ListedFile {
  readonly relative: string; // POSIX relative path
  readonly absolute: string;
}

async function listFilesRecursive(
  rootDir: string,
  prefix = "",
): Promise<ListedFile[]> {
  const entries = await fs.readdir(
    path.join(rootDir, ...prefix.split("/").filter(Boolean)),
    { withFileTypes: true },
  );
  const files: ListedFile[] = [];
  for (const entry of [...entries].sort((a, b) => compareCodePoints(a.name, b.name))) {
    const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(rootDir, ...relative.split("/"));
    if (entry.isSymbolicLink()) {
      throw storeError("STORE_CORRUPT", "Artifact tree contains a symlink.");
    }
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(rootDir, relative)));
    } else if (entry.isFile()) {
      files.push({ relative, absolute });
    }
  }
  return files;
}

function validateArtifactPath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    throw storeError("STORE_CORRUPT", "Backup manifest contains an invalid artifact path.");
  }
  const segments = value.split("/");
  if (
    value.includes("\\") ||
    value.startsWith("/") ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\0"),
    )
  ) {
    throw storeError("STORE_CORRUPT", "Backup manifest contains an unsafe artifact path.");
  }
  return value;
}

async function connectClient(databaseUrl: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    return client;
  } catch {
    await client.end().catch(() => undefined);
    throw storeError("STORE_IO", "PostgreSQL connection failed.");
  }
}

async function readMigrations(client: pg.Client): Promise<string[]> {
  const result = await client.query(
    "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name",
  );
  return result.rows.map((row) => String((row as { migration_name: unknown }).migration_name));
}

async function presentTables(client: pg.Client): Promise<Set<string>> {
  const result = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
  );
  return new Set(
    result.rows.map((row) => String((row as { table_name: unknown }).table_name)),
  );
}

async function readTableCounts(
  client: pg.Client,
  tolerateMissing: boolean,
): Promise<Record<string, number>> {
  const present = await presentTables(client);
  if (!present.has("server_meta")) {
    throw storeError(
      "STORE_CORRUPT",
      "Database schema is missing server_meta or is not migrated.",
    );
  }
  const counts: Record<string, number> = {};
  for (const table of TABLE_NAMES) {
    if (!present.has(table)) {
      if (tolerateMissing) continue;
      throw storeError(
        "STORE_CORRUPT",
        "Database schema is missing an expected table or is not migrated.",
      );
    }
    try {
      const result = await client.query(`SELECT count(*)::int AS n FROM "${table}"`);
      const row = result.rows[0] as { n: unknown } | undefined;
      const n = row?.n;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
        throw new Error("bad count");
      }
      counts[table] = n;
    } catch {
      throw storeError(
        "STORE_CORRUPT",
        "Database schema is missing an expected table or is not migrated.",
      );
    }
  }
  return counts;
}

async function readArtifactRecords(
  client: pg.Client,
): Promise<Array<{ storageKey: string; sha256: string; byteLength: number }>> {
  const result = await client.query(
    'SELECT "storageKey", sha256, "byteLength" FROM artifact_records ORDER BY "storageKey"',
  );
  return result.rows.map((row) => {
    const record = row as {
      storageKey?: unknown;
      sha256?: unknown;
      byteLength?: unknown;
    };
    return {
      storageKey: String(record.storageKey ?? ""),
      sha256: String(record.sha256 ?? ""),
      byteLength: Number(record.byteLength ?? -1),
    };
  });
}

export async function createServerBackup(
  options: CreateServerBackupOptions,
): Promise<ServerBackupManifest> {
  if (options.databaseUrl.trim().length === 0) {
    throw storeError("STORE_CONFIG", "databaseUrl is required.");
  }
  const artifactsDir = path.resolve(options.artifactsDir);
  const outputDir = path.resolve(options.outputDir);
  await requireDirectory(artifactsDir, "Artifacts directory");
  const artifactsReal = await fs.realpath(artifactsDir);
  const outputReal = await resolveRealPathForNew(outputDir);
  if (
    outputDir === artifactsDir ||
    isInsideOrEqual(outputReal, artifactsReal) ||
    isInsideOrEqual(outputDir, artifactsDir)
  ) {
    throw storeError("STORE_CONFIG", "Backup output directory must be outside the artifact store.");
  }
  const existing = await fs.lstat(outputDir).catch(() => null);
  if (existing !== null) {
    throw storeError("STORE_CONFLICT", "Backup output directory already exists.");
  }

  const dumpCommand =
    options.pgDumpCommand ?? process.env["CHANGEIMPACT_PG_DUMP"] ?? "pg_dump";
  const connection = splitDatabaseUrl(options.databaseUrl);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (connection.password !== undefined) {
    env["PGPASSWORD"] = connection.password;
  }

  await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
  try {
    const dumpPath = path.join(outputDir, "database.dump");
    runPgTool(
      dumpCommand,
      [
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        `--file=${dumpPath}`,
        `--dbname=${connection.safeUrl}`,
      ],
      env,
      "pg_dump failed",
    );
    const dumpStat = await fs.stat(dumpPath).catch(() => null);
    if (dumpStat === null || !dumpStat.isFile() || dumpStat.size === 0) {
      throw storeError("STORE_IO", "pg_dump did not produce a non-empty dump file.");
    }
    const dumpHash = await hashFile(dumpPath);
    if (dumpHash.bytes !== dumpStat.size) {
      throw storeError("STORE_IO", "Dump size changed while hashing.");
    }

    // Copy the artifact tree while streaming-hashing every file.
    const artifactEntries: BackupArtifactEntry[] = [];
    const artifactFiles = await listFilesRecursive(artifactsDir);
    const backupArtifactsDir = path.join(outputDir, "artifacts");
    await fs.mkdir(backupArtifactsDir, { recursive: true, mode: 0o700 });
    for (const file of artifactFiles) {
      const destination = path.join(backupArtifactsDir, ...file.relative.split("/"));
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const copied = await copyAndHash(file.absolute, destination);
      const verified = await hashFile(destination);
      if (verified.sha256 !== copied.sha256 || verified.bytes !== copied.bytes) {
        throw storeError("STORE_IO", "Artifact copy verification failed.");
      }
      artifactEntries.push({
        path: file.relative,
        bytes: copied.bytes,
        sha256: copied.sha256,
      });
    }
    artifactEntries.sort((a, b) => compareCodePoints(a.path, b.path));

    const client = await connectClient(options.databaseUrl);
    let serverVersion: string;
    let migrations: string[];
    let tableCounts: Record<string, number>;
    let artifactRecords: Array<{ storageKey: string; sha256: string; byteLength: number }>;
    try {
      const versionResult = await client.query("SHOW server_version");
      const versionRow = versionResult.rows[0] as { server_version?: unknown } | undefined;
      serverVersion = String(versionRow?.server_version ?? "");
      if (serverVersion.length === 0) {
        throw storeError("STORE_CORRUPT", "Could not read PostgreSQL server version.");
      }
      try {
        migrations = await readMigrations(client);
      } catch {
        throw storeError(
          "STORE_CORRUPT",
          "Database is not initialized with the expected Prisma migrations.",
        );
      }
      // Older backups may predate the latest migration (e.g. audit_events
      // added in the fourth migration); record the tables the schema has.
      tableCounts = await readTableCounts(client, true);
      artifactRecords = await readArtifactRecords(client);
    } finally {
      await client.end().catch(() => undefined);
    }

    const byPath = new Map(artifactEntries.map((entry) => [entry.path, entry]));
    for (const record of artifactRecords) {
      const relative = validateArtifactPath(record.storageKey);
      const entry = byPath.get(relative);
      if (
        entry === undefined ||
        entry.sha256 !== record.sha256 ||
        entry.bytes !== record.byteLength
      ) {
        throw storeError(
          "STORE_CORRUPT",
          "An artifact referenced by the database is missing or does not match its recorded hash.",
        );
      }
    }

    const manifest: ServerBackupManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      toolVersion: BACKUP_TOOL_VERSION,
      createdAt: (options.now ?? new Date()).toISOString(),
      postgresServerVersion: serverVersion,
      migrations,
      tableCounts,
      artifactRecords: artifactRecords.length,
      dump: {
        file: "database.dump",
        format: "pg_dump-custom",
        bytes: dumpHash.bytes,
        sha256: dumpHash.sha256,
      },
      artifacts: artifactEntries,
    };
    const tempManifest = path.join(outputDir, "manifest.json.tmp");
    await fs.writeFile(tempManifest, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(tempManifest, path.join(outputDir, "manifest.json"));
    return manifest;
  } catch (error) {
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(raw: unknown): ServerBackupManifest {
  if (!isRecord(raw) || raw["schemaVersion"] !== BACKUP_SCHEMA_VERSION) {
    throw storeError("STORE_CORRUPT", "Backup manifest schema is unsupported.");
  }
  const migrations = raw["migrations"];
  if (
    !Array.isArray(migrations) ||
    migrations.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw storeError("STORE_CORRUPT", "Backup manifest migrations are invalid.");
  }
  const tableCountsRaw = raw["tableCounts"];
  if (!isRecord(tableCountsRaw)) {
    throw storeError("STORE_CORRUPT", "Backup manifest table counts are invalid.");
  }
  const tableCounts: Record<string, number> = {};
  for (const table of TABLE_NAMES) {
    const value = tableCountsRaw[table];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw storeError("STORE_CORRUPT", "Backup manifest table counts are invalid.");
    }
    tableCounts[table] = value;
  }
  if (tableCounts["server_meta"] === undefined) {
    throw storeError("STORE_CORRUPT", "Backup manifest is missing server_meta counts.");
  }
  const artifactRecords = raw["artifactRecords"];
  if (
    typeof artifactRecords !== "number" ||
    !Number.isInteger(artifactRecords) ||
    artifactRecords < 0
  ) {
    throw storeError("STORE_CORRUPT", "Backup manifest artifact record count is invalid.");
  }
  const dump = raw["dump"];
  if (!isRecord(dump)) {
    throw storeError("STORE_CORRUPT", "Backup manifest dump metadata is invalid.");
  }
  if (
    dump["file"] !== "database.dump" ||
    dump["format"] !== "pg_dump-custom" ||
    typeof dump["bytes"] !== "number" ||
    !Number.isInteger(dump["bytes"]) ||
    dump["bytes"] <= 0 ||
    typeof dump["sha256"] !== "string" ||
    !HEX64.test(dump["sha256"])
  ) {
    throw storeError("STORE_CORRUPT", "Backup manifest dump metadata is invalid.");
  }
  const artifactsRaw = raw["artifacts"];
  if (!Array.isArray(artifactsRaw)) {
    throw storeError("STORE_CORRUPT", "Backup manifest artifacts are invalid.");
  }
  const seenPaths = new Set<string>();
  const artifacts: BackupArtifactEntry[] = [];
  for (const item of artifactsRaw) {
    if (
      !isRecord(item) ||
      typeof item["bytes"] !== "number" ||
      !Number.isInteger(item["bytes"]) ||
      item["bytes"] < 0 ||
      typeof item["sha256"] !== "string" ||
      !HEX64.test(item["sha256"])
    ) {
      throw storeError("STORE_CORRUPT", "Backup manifest artifact entry is invalid.");
    }
    const artifactPath = validateArtifactPath(item["path"]);
    if (seenPaths.has(artifactPath)) {
      throw storeError("STORE_CORRUPT", "Backup manifest lists an artifact twice.");
    }
    seenPaths.add(artifactPath);
    artifacts.push({
      path: artifactPath,
      bytes: item["bytes"],
      sha256: item["sha256"],
    });
  }
  artifacts.sort((a, b) => compareCodePoints(a.path, b.path));
  const toolVersion = raw["toolVersion"];
  const createdAt = raw["createdAt"];
  const postgresServerVersion = raw["postgresServerVersion"];
  if (
    typeof toolVersion !== "string" ||
    typeof createdAt !== "string" ||
    typeof postgresServerVersion !== "string"
  ) {
    throw storeError("STORE_CORRUPT", "Backup manifest metadata is invalid.");
  }
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    toolVersion,
    createdAt,
    postgresServerVersion,
    migrations: migrations as string[],
    tableCounts,
    artifactRecords,
    dump: {
      file: "database.dump",
      format: "pg_dump-custom",
      bytes: dump["bytes"] as number,
      sha256: dump["sha256"] as string,
    },
    artifacts,
  };
}

export async function restoreServerBackup(
  options: RestoreServerBackupOptions,
): Promise<RestoreServerBackupResult> {
  if (options.targetDatabaseUrl.trim().length === 0) {
    throw storeError("STORE_CONFIG", "targetDatabaseUrl is required.");
  }
  const backupDir = path.resolve(options.backupDir);
  const targetArtifactsDir = path.resolve(options.targetArtifactsDir);
  await requireDirectory(backupDir, "Backup directory");
  const backupDirReal = await fs.realpath(backupDir);
  const targetArtifactsReal = await resolveRealPathForNew(targetArtifactsDir);
  if (
    isInsideOrEqual(targetArtifactsDir, backupDir) ||
    isInsideOrEqual(targetArtifactsReal, backupDirReal)
  ) {
    throw storeError(
      "STORE_CONFIG",
      "Target artifacts directory must be outside the backup directory.",
    );
  }

  const manifestText = await fs
    .readFile(path.join(backupDir, "manifest.json"), "utf8")
    .catch(() => {
      throw storeError("STORE_CORRUPT", "Backup manifest.json is missing or unreadable.");
    });
  let manifest: ServerBackupManifest;
  try {
    manifest = parseManifest(JSON.parse(manifestText) as unknown);
  } catch (error) {
    if (error instanceof ServerStoreError) throw error;
    throw storeError("STORE_CORRUPT", "Backup manifest is not valid JSON.");
  }

  const dumpPath = path.join(backupDir, manifest.dump.file);
  const dumpStat = await fs.stat(dumpPath).catch(() => null);
  if (dumpStat === null || !dumpStat.isFile()) {
    throw storeError("STORE_CORRUPT", "Backup dump file is missing.");
  }
  const dumpHash = await hashFile(dumpPath);
  if (dumpHash.bytes !== manifest.dump.bytes || dumpHash.sha256 !== manifest.dump.sha256) {
    throw storeError("STORE_CORRUPT", "Backup dump checksum verification failed.");
  }

  const backupArtifactsDir = path.join(backupDir, "artifacts");
  const backupArtifactsStat = await fs.stat(backupArtifactsDir).catch(() => null);
  if (
    manifest.artifacts.length > 0 &&
    (backupArtifactsStat === null || !backupArtifactsStat.isDirectory())
  ) {
    throw storeError("STORE_CORRUPT", "Backup artifacts directory is missing.");
  }
  const actualArtifactFiles =
    backupArtifactsStat !== null && backupArtifactsStat.isDirectory()
      ? await listFilesRecursive(backupArtifactsDir)
      : [];
  const actualArtifactByPath = new Map(
    actualArtifactFiles.map((file) => [file.relative, file.absolute]),
  );
  const expectedPaths = new Set(manifest.artifacts.map((entry) => entry.path));
  if (
    actualArtifactByPath.size !== expectedPaths.size ||
    [...expectedPaths].some((item) => !actualArtifactByPath.has(item))
  ) {
    throw storeError("STORE_CORRUPT", "Backup artifact file list does not match the manifest.");
  }
  for (const entry of manifest.artifacts) {
    const absolute = actualArtifactByPath.get(entry.path);
    if (absolute === undefined) {
      throw storeError("STORE_CORRUPT", "Backup artifact is missing.");
    }
    const verified = await hashFile(absolute);
    if (verified.bytes !== entry.bytes || verified.sha256 !== entry.sha256) {
      throw storeError("STORE_CORRUPT", "Backup artifact checksum verification failed.");
    }
  }

  // Target preconditions: a NEW/empty database and absent/empty artifacts dir.
  const targetArtifactsExisted = await assertEmptyOrMissingDir(
    targetArtifactsDir,
    "Target artifacts directory",
  );
  const precheckClient = await connectClient(options.targetDatabaseUrl);
  try {
    const tables = await precheckClient.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
    );
    const tableCount = Number((tables.rows[0] as { n?: unknown } | undefined)?.n ?? 0);
    if (tableCount !== 0) {
      throw storeError("STORE_CONFLICT", "Target database is not empty.");
    }
  } finally {
    await precheckClient.end().catch(() => undefined);
  }

  const restoreCommand =
    options.pgRestoreCommand ??
    process.env["CHANGEIMPACT_PG_RESTORE"] ??
    "pg_restore";
  const split = splitDatabaseUrl(options.targetDatabaseUrl);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (split.password !== undefined) env["PGPASSWORD"] = split.password;
  runPgTool(
    restoreCommand,
    [
      "--no-owner",
      "--no-privileges",
      "--exit-on-error",
      "--single-transaction",
      `--dbname=${split.safeUrl}`,
      dumpPath,
    ],
    env,
    "pg_restore failed",
  );

  // Stage artifacts in a sibling temp directory and publish only after all
  // database and artifact checks pass. A failure leaves any pre-existing
  // empty target directory empty (the throwaway target DB must be discarded).
  const targetParent = path.dirname(targetArtifactsDir);
  await fs.mkdir(targetParent, { recursive: true });
  const stagingDir = await fs.mkdtemp(
    path.join(targetParent, ".changeimpact-restore-artifacts-"),
  );
  let published = false;
  let removedEmptyTarget = false;
  try {
    for (const entry of manifest.artifacts) {
      const source = actualArtifactByPath.get(entry.path);
      if (source === undefined) {
        throw storeError("STORE_CORRUPT", "Backup artifact content is missing.");
      }
      const destination = path.join(stagingDir, ...entry.path.split("/"));
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const written = await copyAndHash(source, destination);
      if (written.bytes !== entry.bytes || written.sha256 !== entry.sha256) {
        throw storeError("STORE_IO", "Restored artifact verification failed.");
      }
      const verified = await hashFile(destination);
      if (verified.bytes !== entry.bytes || verified.sha256 !== entry.sha256) {
        throw storeError("STORE_IO", "Restored artifact verification failed.");
      }
    }

    const client = await connectClient(options.targetDatabaseUrl);
    let result: RestoreServerBackupResult;
    try {
      const migrations = await readMigrations(client);
      if (JSON.stringify(migrations) !== JSON.stringify([...manifest.migrations].sort())) {
        throw storeError("STORE_CORRUPT", "Restored migration history does not match the backup.");
      }
      const restoredCounts = await readTableCounts(client, true);
      const expectedTableNames = Object.keys(manifest.tableCounts).sort();
      const restoredTableNames = Object.keys(restoredCounts).sort();
      if (JSON.stringify(restoredTableNames) !== JSON.stringify(expectedTableNames)) {
        throw storeError(
          "STORE_CORRUPT",
          "Restored schema tables do not match the backup manifest.",
        );
      }
      for (const table of expectedTableNames) {
        if (restoredCounts[table] !== manifest.tableCounts[table]) {
          throw storeError("STORE_CORRUPT", "Restored row counts do not match the backup manifest.");
        }
      }
      const records = await readArtifactRecords(client);
      if (records.length !== manifest.artifactRecords) {
        throw storeError("STORE_CORRUPT", "Restored artifact record count does not match the backup.");
      }
      const manifestByPath = new Map(manifest.artifacts.map((entry) => [entry.path, entry]));
      for (const record of records) {
        const relative = validateArtifactPath(record.storageKey);
        const entry = manifestByPath.get(relative);
        if (entry === undefined || entry.sha256 !== record.sha256 || entry.bytes !== record.byteLength) {
          throw storeError(
            "STORE_CORRUPT",
            "Restored artifact references do not match the backup manifest.",
          );
        }
      }
      // Smoke query: workspace metadata must be readable when present.
      if ((manifest.tableCounts["server_meta"] ?? 0) > 0) {
        await client.query('SELECT "workspaceId" FROM server_meta LIMIT 1');
      }
      result = {
        ok: true,
        schemaVersion: BACKUP_SCHEMA_VERSION,
        migrations: migrations.length,
        tables: expectedTableNames.length,
        tableRows: expectedTableNames.reduce(
          (sum, table) => sum + (manifest.tableCounts[table] ?? 0),
          0,
        ),
        artifactRecords: records.length,
        artifacts: manifest.artifacts.length,
      };
    } finally {
      await client.end().catch(() => undefined);
    }

    if (targetArtifactsExisted) {
      await fs.rmdir(targetArtifactsDir);
      removedEmptyTarget = true;
    }
    await fs.rename(stagingDir, targetArtifactsDir);
    published = true;
    return result;
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (removedEmptyTarget) {
      await fs.mkdir(targetArtifactsDir, { recursive: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (!published) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
