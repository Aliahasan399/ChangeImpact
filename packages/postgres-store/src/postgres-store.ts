import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { z } from "zod";
import {
  FileArtifactStore,
  GitHubBindingSchema,
  GitHubDeliveryRecordSchema,
  RepositoryRecordSchema,
  RUN_STATUSES,
  RUN_TRANSITIONS,
  RunRecordSchema,
  ServerMetaSchema,
  ServerStoreError,
  TOKEN_SCOPES_SET,
  TokenRecordSchema,
  GITHUB_DELIVERY_TRANSITIONS,
  type ArtifactStore,
  type CreatedToken,
  type GitHubBinding,
  type GitHubDeliveryPatch,
  type GitHubDeliveryRecord,
  type GitHubDeliveryState,
  type ListRunsPageInput,
  type ListRunsPageResult,
  type NewGitHubDelivery,
  type RepositoryRecord,
  type RunIndexEntry,
  type RunRecord,
  type RunStatus,
  type RunTransitionPatch,
  type ServerStore,
  type SseEventRecord,
  type TokenAdminStore,
  type TokenPrincipal,
  type TokenRecord,
} from "@changeimpact/server-store";
import type { ScanConfig } from "@changeimpact/core";
import type { TokenScope } from "@changeimpact/core/api";
import { Prisma, PrismaClient } from "./generated/client/client.js";

/**
 * PostgreSQL adapter for the ServerStore interface (ADR-035 R-A/R-B):
 * Prisma 7 over an injected pg Pool; report bytes stay in the verified
 * file artifact store while hashes/lengths live in ArtifactRecord rows.
 * Boot recovery is a no-op (A3) — lease expiry is owned by the worker
 * reconciler, so an API restart never fails queued runs.
 */

const MAX_TOKENS = 1000;
const MAX_REPOSITORIES = 10_000;
const MAX_DELIVERIES = 10_000;
const MAX_GITHUB_ATTEMPTS = 5;
const MAX_RUN_ATTEMPTS = 3;
const MAX_RETAINED_EVENTS = 500;
const MAX_RETAINED_EVENT_BYTES = 256 * 1024;
const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface PostgresServerStoreOptions {
  connectionString: string;
  dataDir: string;
  poolMax?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  artifacts?: ArtifactStore;
}

type DbRunWithEvents = Prisma.AnalysisRunGetPayload<{
  include: { events: true };
}>;

// Explicit row shapes: Prisma 7.10.1 delegate result types collapse to
// any[] under this repo's TS 6.0.3 for arg-bearing findMany calls, and
// the generated $transaction callback type (Omit<...>) drops model
// delegates. Transaction callbacks therefore cast once to PrismaClient
// (see the txRaw pattern below) and query results are annotated with
// these structural row types, which the mappers validate via zod.
interface DbTokenRow {
  tokenId: string;
  workspaceId: string;
  secretHash: string;
  scopes: string[];
  label: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

interface DbRepositoryRow {
  id: string;
  workspaceId: string;
  canonicalPath: string;
  canonicalKey: string;
  gitRepositoryId: string;
  displayName: string;
  createdAt: Date;
}

interface DbRunIndexRow {
  id: string;
  workspaceId: string;
  apiRepositoryId: string;
  status: string;
  createdAt: Date;
  idempotencyKeyHash: string;
  requestHash: string;
}

interface DbDeliveryRow {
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
  state: string;
  attempts: number;
  lastErrorCode: string | null;
  runId: string | null;
  semanticKey: string | null;
  effectiveConfig: unknown;
  outcome: unknown;
  checkRunId: number | null;
  commentId: number | null;
  publishedAt: Date | null;
  publishAttempts: number;
  annotationsSent: number;
  claimedBy: string | null;
  leaseExpiresAt: Date | null;
  fenceToken: number;
  nextRetryAt: Date | null;
  receivedAt: Date;
  updatedAt: Date;
}

interface DbBindingRow {
  workspaceId: string;
  githubRepositoryId: number;
  apiRepositoryId: string;
  createdAt: Date;
}

interface DbEventRow {
  id: bigint;
  runId: string;
  seq: number;
  type: string;
  timestamp: Date;
  stage: string | null;
  stageIndex: number | null;
  stageCount: number | null;
  code: string | null;
}

function corruptError(): ServerStoreError {
  return new ServerStoreError("STORE_CORRUPT", "Server store data is invalid.");
}

function configError(message: string): ServerStoreError {
  return new ServerStoreError("STORE_CONFIG", message);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function iso(value: Date | null | undefined): string | null {
  return value === undefined || value === null ? null : value.toISOString();
}

function dateOrNull(value: string | null | undefined): Date | null {
  if (value === undefined || value === null) return null;
  return new Date(value);
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

function isForeignKeyViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2003";
}

function toSseEvent(row: {
  seq: number;
  runId: string;
  type: string;
  timestamp: Date;
  stage: string | null;
  stageIndex: number | null;
  stageCount: number | null;
  code: string | null;
}): SseEventRecord {
  return {
    seq: row.seq,
    runId: row.runId,
    type: row.type as SseEventRecord["type"],
    timestamp: row.timestamp.toISOString(),
    ...(row.stage !== null ? { stage: row.stage } : {}),
    ...(row.stageIndex !== null ? { stageIndex: row.stageIndex } : {}),
    ...(row.stageCount !== null ? { stageCount: row.stageCount } : {}),
    ...(row.code !== null ? { code: row.code } : {}),
  };
}

export class PostgresServerStore implements ServerStore, TokenAdminStore {
  private readonly pool: pg.Pool;
  private readonly prisma: PrismaClient;
  private readonly artifacts: ArtifactStore;
  private initialized = false;

  constructor(options: PostgresServerStoreOptions) {
    if (
      options.connectionString === undefined ||
      options.connectionString.trim().length === 0
    ) {
      throw configError("DATABASE_URL is required for PostgreSQL storage.");
    }
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.poolMax ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
      idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    });
    // A pooled idle-client error must never crash the host process.
    this.pool.on("error", () => undefined);
    this.prisma = new PrismaClient({
      adapter: new PrismaPg(this.pool),
    });
    this.artifacts =
      options.artifacts ?? new FileArtifactStore(options.dataDir);
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect().catch(() => undefined);
    await this.pool.end().catch(() => undefined);
  }

  private async metaRow() {
    const meta = await this.prisma.serverMeta.findUnique({
      where: { id: 1 },
    });
    if (meta === null) throw corruptError();
    return meta;
  }

  async init(): Promise<{ workspaceId: string }> {
    let meta = await this.prisma.serverMeta
      .findUnique({ where: { id: 1 } })
      .catch((error: unknown) => {
        // Log only the Prisma error code — never messages or URLs,
        // which can embed connection details (LOW-7 review).
        process.stderr.write(
          `${JSON.stringify({
            event: "postgres.store_init_failed",
            code:
              (error as { code?: unknown } | null)?.code ?? "unknown",
          })}\n`,
        );
        throw new ServerStoreError(
          "STORE_CORRUPT",
          "PostgreSQL schema is not reachable or not migrated.",
        );
      });
    if (meta === null) {
      try {
        meta = await this.prisma.serverMeta.create({
          data: {
            id: 1,
            workspaceId: randomUUID(),
            cursorKey: randomBytes(32).toString("hex"),
          },
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        meta = await this.metaRow();
      }
    }
    if (!/^[a-f0-9]{64}$/u.test(meta.cursorKey)) throw corruptError();
    this.initialized = true;
    return { workspaceId: meta.workspaceId };
  }

  /**
   * Readiness (ADR-035 A11): connectivity + singleton meta + at least
   * one finished Prisma migration recorded. Never auto-migrates.
   */
  async validateReady(): Promise<void> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      const rows = await this.prisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count FROM "_prisma_migrations"
        WHERE finished_at IS NOT NULL`;
      const count = rows[0]?.count ?? 0n;
      if (count < 1n) throw corruptError();
    } catch (error) {
      if (error instanceof ServerStoreError) throw error;
      process.stderr.write(
        `${JSON.stringify({
          event: "postgres.store_ready_failed",
          code: (error as { code?: unknown } | null)?.code ?? "unknown",
        })}\n`,
      );
      throw corruptError();
    }
    const meta = await this.metaRow();
    if (!/^[a-f0-9]{64}$/u.test(meta.cursorKey)) throw corruptError();
  }

  async workspaceId(): Promise<string> {
    if (!this.initialized) await this.init();
    return (await this.metaRow()).workspaceId;
  }

  async cursorKey(): Promise<string> {
    if (!this.initialized) await this.init();
    return (await this.metaRow()).cursorKey;
  }

  // --- Tokens ---

  private toTokenRecord(row: DbTokenRow): TokenRecord {
    return {
      tokenId: row.tokenId,
      workspaceId: row.workspaceId,
      secretHash: row.secretHash,
      scopes: row.scopes as TokenScope[],
      label: row.label,
      createdAt: row.createdAt.toISOString(),
      expiresAt: iso(row.expiresAt),
      revokedAt: iso(row.revokedAt),
    };
  }

  async listTokens(workspaceId: string): Promise<TokenRecord[]> {
    if (!this.initialized) await this.init();
    const rows: DbTokenRow[] = await this.prisma.tokenRecord.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "asc" }, { tokenId: "asc" }],
    });
    return rows.map((row) => this.toTokenRecord(row));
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
    if (
      input.expiresAt !== null &&
      Number.isNaN(Date.parse(input.expiresAt))
    ) {
      throw configError("Token expiry is invalid.");
    }
    const tokenId = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    const row = await this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const count = await tx.tokenRecord.count();
      if (count >= MAX_TOKENS) throw configError("Token store is full.");
      return tx.tokenRecord.create({
        data: {
          tokenId,
          workspaceId: input.workspaceId,
          secretHash: sha256Hex(secret),
          scopes: [...input.scopes],
          label: input.label,
          expiresAt: dateOrNull(input.expiresAt),
          revokedAt: null,
        },
      });
    });
    return {
      record: this.toTokenRecord(row),
      rawToken: `ci_${tokenId}.${secret}`,
    };
  }

  async revokeToken(workspaceId: string, tokenId: string): Promise<boolean> {
    if (!this.initialized) await this.init();
    const result = await this.prisma.tokenRecord.updateMany({
      where: { tokenId, workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return result.count > 0;
  }

  async verifyToken(rawToken: string): Promise<TokenPrincipal | null> {
    if (!this.initialized) await this.init();
    const match = /^ci_([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/u.exec(rawToken);
    if (match === null) return null;
    const row = await this.prisma.tokenRecord.findUnique({
      where: { tokenId: match[1] ?? "" },
    });
    if (row === null || row.revokedAt !== null) return null;
    if (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now()) {
      return null;
    }
    const candidate = Buffer.from(sha256Hex(match[2] ?? ""), "hex");
    const stored = Buffer.from(row.secretHash, "hex");
    if (
      candidate.length !== stored.length ||
      !timingSafeEqual(candidate, stored)
    ) {
      return null;
    }
    const record = this.toTokenRecord(row);
    return {
      tokenId: record.tokenId,
      workspaceId: record.workspaceId,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
    };
  }

  // --- Repositories ---

  private toRepositoryRecord(row: DbRepositoryRow): RepositoryRecord {
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      canonicalPath: row.canonicalPath,
      canonicalKey: row.canonicalKey,
      gitRepositoryId: row.gitRepositoryId,
      displayName: row.displayName,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async listRepositories(workspaceId: string): Promise<RepositoryRecord[]> {
    if (!this.initialized) await this.init();
    const rows: DbRepositoryRow[] =
      await this.prisma.repositoryRecord.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map((row) => this.toRepositoryRecord(row));
  }

  async getRepository(
    workspaceId: string,
    id: string,
  ): Promise<RepositoryRecord | null> {
    if (!this.initialized) await this.init();
    const row = await this.prisma.repositoryRecord.findFirst({
      where: { id, workspaceId },
    });
    return row === null ? null : this.toRepositoryRecord(row);
  }

  async registerRepository(input: {
    workspaceId: string;
    canonicalPath: string;
    canonicalKey: string;
    gitRepositoryId: string;
    displayName: string;
  }): Promise<{ record: RepositoryRecord; created: boolean }> {
    if (!this.initialized) await this.init();
    const existing = await this.prisma.repositoryRecord.findUnique({
      where: {
        workspaceId_canonicalKey: {
          workspaceId: input.workspaceId,
          canonicalKey: input.canonicalKey,
        },
      },
    });
    if (existing !== null) {
      return { record: this.toRepositoryRecord(existing), created: false };
    }
    const count = await this.prisma.repositoryRecord.count({
      where: { workspaceId: input.workspaceId },
    });
    if (count >= MAX_REPOSITORIES) {
      throw configError("Repository store is full.");
    }
    try {
      const row = await this.prisma.repositoryRecord.create({
        data: { id: randomUUID(), ...input },
      });
      return { record: this.toRepositoryRecord(row), created: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.prisma.repositoryRecord.findUnique({
        where: {
          workspaceId_canonicalKey: {
            workspaceId: input.workspaceId,
            canonicalKey: input.canonicalKey,
          },
        },
      });
      if (raced === null) throw error;
      return { record: this.toRepositoryRecord(raced), created: false };
    }
  }

  // --- Runs ---

  private toRunRecord(row: DbRunWithEvents): RunRecord {
    let parsed: RunRecord;
    try {
      parsed = RunRecordSchema.parse({
        id: row.id,
        workspaceId: row.workspaceId,
        apiRepositoryId: row.apiRepositoryId,
        gitRepositoryId: row.gitRepositoryId,
        status: row.status,
        base: row.base,
        head: row.head,
        worktree: row.worktree,
        comparison: row.comparison,
        includeUntracked: row.includeUntracked,
        requestHash: row.requestHash,
        idempotencyKeyHash: row.idempotencyKeyHash,
        createdAt: row.createdAt.toISOString(),
        startedAt: iso(row.startedAt),
        completedAt: iso(row.completedAt),
        analysisId: row.analysisId,
        errorCode: row.errorCode,
        partial: row.partial,
        summary: row.summary,
        effectiveScanConfig: row.effectiveScanConfig,
        claimedBy: row.claimedBy,
        leaseExpiresAt: iso(row.leaseExpiresAt),
        fenceToken: row.fenceToken,
        attempts: row.attempts,
        cancelRequestedAt: iso(row.cancelRequestedAt),
        deadLetterAt: iso(row.deadLetterAt),
        nextEventSeq: row.nextEventSeq,
        events: row.events.map(toSseEvent),
      });
    } catch {
      throw corruptError();
    }
    return parsed;
  }

  private async loadRunRow(
    runId: string,
  ): Promise<DbRunWithEvents | null> {
    return this.prisma.analysisRun.findUnique({
      where: { id: runId },
      include: { events: { orderBy: { seq: "asc" } } },
    });
  }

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
    const replay = async (): Promise<{ record: RunRecord; created: boolean }> => {
      const existing = await this.prisma.analysisRun.findUnique({
        where: {
          workspaceId_idempotencyKeyHash: {
            workspaceId: input.workspaceId,
            idempotencyKeyHash: input.idempotencyKeyHash,
          },
        },
        include: { events: { orderBy: { seq: "asc" } } },
      });
      if (existing === null) throw corruptError();
      if (existing.requestHash !== input.requestHash) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "Idempotency key was already used with a different request.",
        );
      }
      return { record: this.toRunRecord(existing), created: false };
    };
    const existing = await this.prisma.analysisRun.findUnique({
      where: {
        workspaceId_idempotencyKeyHash: {
          workspaceId: input.workspaceId,
          idempotencyKeyHash: input.idempotencyKeyHash,
        },
      },
      select: { id: true },
    });
    if (existing !== null) return replay();
    try {
      const row = await this.prisma.analysisRun.create({
        data: {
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
          createdAt: new Date(),
          ...(input.effectiveScanConfig !== undefined
            ? {
                effectiveScanConfig:
                  input.effectiveScanConfig === null
                    ? Prisma.DbNull
                    : input.effectiveScanConfig,
              }
            : {}),
        },
        include: { events: true },
      });
      return { record: this.toRunRecord(row), created: true };
    } catch (error) {
      if (isUniqueViolation(error)) return replay();
      if (isForeignKeyViolation(error)) {
        throw configError("Referenced repository does not exist.");
      }
      throw error;
    }
  }

  async getRun(
    workspaceId: string,
    runId: string,
  ): Promise<RunRecord | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    const row = await this.loadRunRow(runId);
    if (row === null || row.workspaceId !== workspaceId) return null;
    return this.toRunRecord(row);
  }

  async listRunIndex(workspaceId: string): Promise<RunIndexEntry[]> {
    if (!this.initialized) await this.init();
    const rows: DbRunIndexRow[] = await this.prisma.analysisRun.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      select: {
        id: true,
        workspaceId: true,
        apiRepositoryId: true,
        status: true,
        createdAt: true,
        idempotencyKeyHash: true,
        requestHash: true,
      },
    });
    return rows.map((row) => {
      if (!(RUN_STATUSES as readonly string[]).includes(row.status)) {
        throw corruptError();
      }
      return {
        runId: row.id,
        workspaceId: row.workspaceId,
        apiRepositoryId: row.apiRepositoryId,
        status: row.status as RunStatus,
        createdAt: row.createdAt.toISOString(),
        idempotencyKeyHash: row.idempotencyKeyHash,
        requestHash: row.requestHash,
      };
    });
  }

  async listRunsPage(
    workspaceId: string,
    input: ListRunsPageInput,
  ): Promise<ListRunsPageResult> {
    if (!this.initialized) await this.init();
    const limit = Math.max(1, Math.min(input.limit, 1000));
    const baseWhere: Prisma.AnalysisRunWhereInput = {
      workspaceId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.repositoryId !== undefined
        ? { apiRepositoryId: input.repositoryId }
        : {}),
    };
    let where: Prisma.AnalysisRunWhereInput = baseWhere;
    if (input.cursor !== undefined && input.cursor !== null) {
      const cursorDate = new Date(input.cursor.createdAt);
      if (Number.isNaN(cursorDate.getTime())) {
        return { runs: [], nextCursor: null, corruptRunCount: 0 };
      }
      where = {
        AND: [
          baseWhere,
          {
            OR: [
              { createdAt: { lt: cursorDate } },
              {
                createdAt: cursorDate,
                id: { lt: input.cursor.runId },
              },
            ],
          },
        ],
      };
    }
    const rows: DbRunWithEvents[] =
      await this.prisma.analysisRun.findMany({
        where,
        include: { events: { orderBy: { seq: "asc" } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
    const pageRows = rows.slice(0, limit);
    const last = pageRows[pageRows.length - 1];
    return {
      runs: pageRows.map((row) => this.toRunRecord(row)),
      nextCursor:
        rows.length > limit && last !== undefined
          ? { createdAt: last.createdAt.toISOString(), runId: last.id }
          : null,
      corruptRunCount: 0,
    };
  }

  async transitionRun(
    workspaceId: string,
    runId: string,
    to: RunStatus,
    patch: RunTransitionPatch = {},
  ): Promise<RunRecord> {
    if (!this.initialized) await this.init();
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.analysisRun.findUnique({
        where: { id: runId },
        select: { workspaceId: true, status: true },
      });
      if (current === null || current.workspaceId !== workspaceId) {
        throw corruptError();
      }
      const allowed =
        RUN_TRANSITIONS[current.status as RunStatus] ?? [];
      if (!allowed.includes(to)) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          `Illegal run transition ${current.status} -> ${to}.`,
        );
      }
      const data: Prisma.AnalysisRunUpdateInput = { status: to };
      if (patch.startedAt !== undefined) data.startedAt = dateOrNull(patch.startedAt);
      if (patch.completedAt !== undefined) {
        data.completedAt = dateOrNull(patch.completedAt);
      }
      if (patch.analysisId !== undefined) data.analysisId = patch.analysisId;
      if (patch.errorCode !== undefined) data.errorCode = patch.errorCode;
      if (patch.partial !== undefined) data.partial = patch.partial;
      if (patch.summary !== undefined) {
        data.summary =
          patch.summary === null ? Prisma.DbNull : patch.summary;
      }
      if (patch.effectiveScanConfig !== undefined) {
        data.effectiveScanConfig =
          patch.effectiveScanConfig === null
            ? Prisma.DbNull
            : patch.effectiveScanConfig;
      }
      if (patch.claimedBy !== undefined) data.claimedBy = patch.claimedBy;
      if (patch.leaseExpiresAt !== undefined) {
        data.leaseExpiresAt = dateOrNull(patch.leaseExpiresAt);
      }
      if (patch.fenceToken !== undefined) data.fenceToken = patch.fenceToken;
      if (patch.attempts !== undefined) data.attempts = patch.attempts;
      if (patch.cancelRequestedAt !== undefined) {
        data.cancelRequestedAt = dateOrNull(patch.cancelRequestedAt);
      }
      if (patch.deadLetterAt !== undefined) {
        data.deadLetterAt = dateOrNull(patch.deadLetterAt);
      }
      // CAS on the observed status (HIGH-2 review): a concurrent
      // transition (e.g. cancel vs start) makes count 0 instead of
      // silently resurrecting the run. RUN_TRANSITIONS has no
      // self-transitions, so the status predicate is a complete CAS.
      const result = await tx.analysisRun.updateMany({
        where: { id: runId, workspaceId, status: current.status },
        data,
      });
      if (result.count === 0) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          `Illegal run transition ${current.status} -> ${to}.`,
        );
      }
      const updated = await tx.analysisRun.findUnique({
        where: { id: runId },
        include: { events: { orderBy: { seq: "asc" } } },
      });
      if (updated === null) throw corruptError();
      return this.toRunRecord(updated);
    });
  }

  async claimRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<RunRecord | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.analysisRun.findUnique({
        where: { id: runId },
        select: {
          workspaceId: true,
          status: true,
          fenceToken: true,
          startedAt: true,
        },
      });
      if (
        current === null ||
        current.workspaceId !== workspaceId ||
        current.status !== "queued"
      ) {
        return null;
      }
      const result = await tx.analysisRun.updateMany({
        where: {
          id: runId,
          workspaceId,
          status: "queued",
          fenceToken: current.fenceToken,
        },
        data: {
          status: "running",
          claimedBy,
          leaseExpiresAt: dateOrNull(leaseExpiresAt),
          fenceToken: { increment: 1 },
          attempts: { increment: 1 },
          startedAt: current.startedAt ?? new Date(),
        },
      });
      if (result.count === 0) return null;
      const updated = await tx.analysisRun.findUnique({
        where: { id: runId },
        include: { events: { orderBy: { seq: "asc" } } },
      });
      return updated === null ? null : this.toRunRecord(updated);
    });
  }

  async heartbeatRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    if (!UUID_SHAPE.test(runId)) return false;
    if (!this.initialized) await this.init();
    const result = await this.prisma.analysisRun.updateMany({
      where: {
        id: runId,
        workspaceId,
        status: "running",
        claimedBy,
        fenceToken,
      },
      data: { leaseExpiresAt: dateOrNull(leaseExpiresAt) },
    });
    return result.count > 0;
  }

  async requeueExpiredRun(
    workspaceId: string,
    runId: string,
    now: string,
  ): Promise<RunRecord | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    const nowDate = new Date(now);
    if (Number.isNaN(nowDate.getTime())) return null;
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.analysisRun.findUnique({
        where: { id: runId },
        select: {
          workspaceId: true,
          status: true,
          fenceToken: true,
          attempts: true,
          leaseExpiresAt: true,
          nextEventSeq: true,
        },
      });
      if (
        current === null ||
        current.workspaceId !== workspaceId ||
        current.status !== "running" ||
        current.leaseExpiresAt === null ||
        current.leaseExpiresAt.getTime() > nowDate.getTime()
      ) {
        return null;
      }
      const exhausted = current.attempts >= MAX_RUN_ATTEMPTS;
      const result = await tx.analysisRun.updateMany({
        where: {
          id: runId,
          workspaceId,
          status: "running",
          fenceToken: current.fenceToken,
          attempts: current.attempts,
          leaseExpiresAt: { lte: nowDate },
        },
        data: exhausted
          ? {
              status: "failed",
              errorCode: "dead-letter",
              deadLetterAt: nowDate,
              completedAt: nowDate,
              claimedBy: null,
              leaseExpiresAt: null,
              fenceToken: { increment: 1 },
              nextEventSeq: { increment: 1 },
            }
          : {
              status: "queued",
              claimedBy: null,
              leaseExpiresAt: null,
              fenceToken: { increment: 1 },
              startedAt: null,
            },
      });
      if (result.count === 0) return null;
      if (exhausted) {
        // Re-read nextEventSeq after our own increment under the row
        // lock: seq = value - 1 cannot collide with a concurrent
        // appendEvent that committed in between (its seq is below).
        const allocated = await tx.analysisRun.findUnique({
          where: { id: runId },
          select: { nextEventSeq: true },
        });
        if (allocated === null) throw corruptError();
        await tx.runEvent.create({
          data: {
            runId,
            seq: allocated.nextEventSeq - 1,
            type: "error",
            timestamp: nowDate,
            code: "dead-letter",
          },
        });
        await this.trimEvents(tx, runId);
      }
      const updated = await tx.analysisRun.findUnique({
        where: { id: runId },
        include: { events: { orderBy: { seq: "asc" } } },
      });
      return updated === null ? null : this.toRunRecord(updated);
    });
  }

  private async trimEvents(
    tx: PrismaClient,
    runId: string,
  ): Promise<void> {
    const retained: DbEventRow[] = await tx.runEvent.findMany({
      where: { runId },
      orderBy: { seq: "asc" },
    });
    let bytes = retained.reduce(
      (sum, row) => sum + JSON.stringify(toSseEvent(row)).length,
      0,
    );
    const dropIds: bigint[] = [];
    let index = 0;
    while (
      index < retained.length &&
      (retained.length - dropIds.length > MAX_RETAINED_EVENTS ||
        bytes > MAX_RETAINED_EVENT_BYTES)
    ) {
      const dropped = retained[index] as (typeof retained)[number];
      bytes -= JSON.stringify(toSseEvent(dropped)).length;
      dropIds.push(dropped.id);
      index += 1;
    }
    if (dropIds.length > 0) {
      await tx.runEvent.deleteMany({ where: { id: { in: dropIds } } });
    }
  }

  async appendEvent(
    workspaceId: string,
    runId: string,
    event: {
      type: SseEventRecord["type"];
      stage?: string | undefined;
      stageIndex?: number | undefined;
      stageCount?: number | undefined;
      code?: string | undefined;
    },
  ): Promise<SseEventRecord> {
    if (!this.initialized) await this.init();
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.analysisRun.findUnique({
        where: { id: runId },
        select: { workspaceId: true },
      });
      if (current === null || current.workspaceId !== workspaceId) {
        throw corruptError();
      }
      const allocated = await tx.analysisRun.update({
        where: { id: runId },
        data: { nextEventSeq: { increment: 1 } },
        select: { nextEventSeq: true },
      });
      const seq = allocated.nextEventSeq - 1;
      const stored = await tx.runEvent.create({
        data: {
          runId,
          seq,
          type: event.type,
          timestamp: new Date(),
          stage: event.stage ?? null,
          stageIndex: event.stageIndex ?? null,
          stageCount: event.stageCount ?? null,
          code: event.code ?? null,
        },
      });
      await this.trimEvents(tx, runId);
      return toSseEvent(stored);
    });
  }

  async listRunEvents(
    workspaceId: string,
    runId: string,
    afterSeq: number,
  ): Promise<SseEventRecord[]> {
    if (!this.initialized) await this.init();
    const run = await this.prisma.analysisRun.findUnique({
      where: { id: runId },
      select: { workspaceId: true },
    });
    if (run === null || run.workspaceId !== workspaceId) return [];
    const rows = await this.prisma.runEvent.findMany({
      where: { runId, seq: { gt: afterSeq } },
      orderBy: { seq: "asc" },
    });
    return rows.map(toSseEvent);
  }

  async saveReports(
    runId: string,
    impactJson: string,
    changeJson: string,
  ): Promise<void> {
    if (!this.initialized) await this.init();
    for (const text of [impactJson, changeJson]) {
      if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "Report artifact exceeds the size limit.",
        );
      }
    }
    await this.artifacts.saveReports(runId, impactJson, changeJson);
    const artifacts = [
      { kind: "impact", text: impactJson },
      { kind: "change", text: changeJson },
    ];
    try {
      await this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
        for (const artifact of artifacts) {
          const data = {
            storageKey: `reports/${runId}/${artifact.kind}.json`,
            sha256: sha256Hex(artifact.text),
            byteLength: Buffer.byteLength(artifact.text, "utf8"),
            schemaVersion: 1,
          };
          await tx.artifactRecord.upsert({
            where: {
              runId_kind: { runId, kind: artifact.kind },
            },
            create: { runId, kind: artifact.kind, ...data },
            update: data,
          });
        }
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new ServerStoreError(
          "STORE_CONFLICT",
          "Run does not exist.",
        );
      }
      throw error;
    }
  }

  async loadReportText(
    runId: string,
    kind: "impact" | "change",
  ): Promise<string | null> {
    if (!UUID_SHAPE.test(runId)) return null;
    if (!this.initialized) await this.init();
    const text = await this.artifacts.loadReportText(runId, kind);
    if (text === null) return null;
    // Content verification (LOW-8 review): when an ArtifactRecord
    // exists, the file bytes must match its SHA-256. An absent row
    // (crash between file publish and row insert) keeps the file
    // adapter's serve-the-bytes behavior; run-status gating in the
    // service layer still applies.
    const row = await this.prisma.artifactRecord.findUnique({
      where: { runId_kind: { runId, kind } },
      select: { sha256: true },
    });
    if (row !== null && sha256Hex(text) !== row.sha256) {
      throw corruptError();
    }
    return text;
  }

  // --- GitHub deliveries ---

  private toDeliveryRecord(row: DbDeliveryRow): GitHubDeliveryRecord {
    try {
      return GitHubDeliveryRecordSchema.parse({
        deliveryId: row.deliveryId,
        workspaceId: row.workspaceId,
        installationId: row.installationId,
        repositoryId: row.repositoryId,
        pullNumber: row.pullNumber,
        action: row.action,
        draft: row.draft,
        baseSha: row.baseSha,
        headSha: row.headSha,
        baseRepositoryId: row.baseRepositoryId,
        headRepositoryId: row.headRepositoryId,
        state: row.state,
        attempts: row.attempts,
        lastErrorCode: row.lastErrorCode,
        runId: row.runId,
        semanticKey: row.semanticKey,
        effectiveConfig: row.effectiveConfig ?? null,
        outcome: row.outcome ?? null,
        checkRunId: row.checkRunId,
        commentId: row.commentId,
        publishedAt: iso(row.publishedAt),
        publishAttempts: row.publishAttempts,
        annotationsSent: row.annotationsSent,
        claimedBy: row.claimedBy,
        leaseExpiresAt: iso(row.leaseExpiresAt),
        fenceToken: row.fenceToken,
        nextRetryAt: iso(row.nextRetryAt),
        receivedAt: row.receivedAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      });
    } catch {
      throw corruptError();
    }
  }

  async recordGitHubDelivery(
    input: NewGitHubDelivery,
  ): Promise<{
    record: GitHubDeliveryRecord;
    deduplicated: boolean;
    requeued: boolean;
  }> {
    if (!this.initialized) await this.init();
    // Concurrent duplicate deliveries (HIGH-1 review): the loser of
    // the deliveryId unique race retries once and lands on the
    // existing-row dedup/requeue branch, never a raw P2002.
    const attempt = (): Promise<{
      record: GitHubDeliveryRecord;
      deduplicated: boolean;
      requeued: boolean;
    }> =>
      this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const now = new Date();
      // In-band retention prune (mirrors the file adapter; the P8-5
      // cleanup job becomes the PG retention authority).
      await tx.gitHubDelivery.deleteMany({
        where: {
          state: { in: ["completed", "failed", "superseded", "held"] },
          updatedAt: { lt: new Date(now.getTime() - DELIVERY_RETENTION_MS) },
        },
      });
      // A newer delivery supersedes still-held drafts for the same PR.
      await tx.gitHubDelivery.updateMany({
        where: {
          workspaceId: input.workspaceId,
          repositoryId: input.repositoryId,
          pullNumber: input.pullNumber,
          state: "held",
          deliveryId: { not: input.deliveryId },
        },
        data: { state: "superseded", updatedAt: now },
      });
      const existingRow = await tx.gitHubDelivery.findUnique({
        where: { deliveryId: input.deliveryId },
      });
      if (existingRow !== null) {
        if (existingRow.workspaceId !== input.workspaceId) {
          throw new ServerStoreError(
            "STORE_CONFLICT",
            "GitHub delivery belongs to another workspace.",
          );
        }
        const existing = this.toDeliveryRecord(existingRow);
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
          const updated = await tx.gitHubDelivery.update({
            where: { deliveryId: input.deliveryId },
            data: {
              state: "queued",
              outcome: Prisma.DbNull,
              publishedAt: null,
              publishAttempts: 0,
              annotationsSent: 0,
              claimedBy: null,
              leaseExpiresAt: null,
              fenceToken: { increment: 1 },
              updatedAt: now,
            },
          });
          return {
            record: this.toDeliveryRecord(updated),
            deduplicated: true,
            requeued: true,
          };
        }
        return { record: existing, deduplicated: true, requeued: false };
      }
      const count = await tx.gitHubDelivery.count();
      if (count >= MAX_DELIVERIES) {
        throw new ServerStoreError(
          "STORE_TOO_LARGE",
          "GitHub delivery inbox is full.",
        );
      }
      const candidate: GitHubDeliveryRecord = {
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
        claimedBy: null,
        leaseExpiresAt: null,
        fenceToken: 0,
        nextRetryAt: null,
        receivedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      let parsed: GitHubDeliveryRecord;
      try {
        parsed = GitHubDeliveryRecordSchema.parse(candidate);
      } catch {
        throw configError("Invalid GitHub store record.");
      }
      const row = await tx.gitHubDelivery.create({
        data: {
          deliveryId: parsed.deliveryId,
          workspaceId: parsed.workspaceId,
          installationId: parsed.installationId,
          repositoryId: parsed.repositoryId,
          pullNumber: parsed.pullNumber,
          action: parsed.action,
          draft: parsed.draft,
          baseSha: parsed.baseSha,
          headSha: parsed.headSha,
          baseRepositoryId: parsed.baseRepositoryId,
          headRepositoryId: parsed.headRepositoryId,
          state: parsed.state,
          attempts: parsed.attempts,
          lastErrorCode: parsed.lastErrorCode,
          runId: parsed.runId,
          semanticKey: parsed.semanticKey,
          ...(parsed.effectiveConfig === null || parsed.effectiveConfig === undefined
            ? {}
            : { effectiveConfig: parsed.effectiveConfig }),
          ...(parsed.outcome === null || parsed.outcome === undefined
            ? {}
            : { outcome: parsed.outcome }),
          checkRunId: parsed.checkRunId ?? null,
          commentId: parsed.commentId ?? null,
          publishedAt: dateOrNull(parsed.publishedAt),
          publishAttempts: parsed.publishAttempts ?? 0,
          annotationsSent: parsed.annotationsSent ?? 0,
          claimedBy: parsed.claimedBy ?? null,
          leaseExpiresAt: dateOrNull(parsed.leaseExpiresAt),
          fenceToken: parsed.fenceToken ?? 0,
          nextRetryAt: dateOrNull(parsed.nextRetryAt),
          receivedAt: dateOrNull(parsed.receivedAt) ?? now,
          updatedAt: dateOrNull(parsed.updatedAt) ?? now,
        },
      });
        return {
          record: this.toDeliveryRecord(row),
          deduplicated: false,
          requeued: false,
        };
      });
    try {
      return await attempt();
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return attempt();
    }
  }

  async getGitHubDelivery(
    deliveryId: string,
    workspaceId?: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    const row = await this.prisma.gitHubDelivery.findUnique({
      where: { deliveryId },
    });
    if (row === null) return null;
    if (workspaceId !== undefined && row.workspaceId !== workspaceId) {
      return null;
    }
    return this.toDeliveryRecord(row);
  }

  async listGitHubDeliveries(
    states?: readonly GitHubDeliveryState[],
    limit = 100,
  ): Promise<GitHubDeliveryRecord[]> {
    if (!this.initialized) await this.init();
    const rows: DbDeliveryRow[] =
      await this.prisma.gitHubDelivery.findMany({
      where:
        states !== undefined ? { state: { in: [...states] } } : {},
      orderBy: [{ receivedAt: "asc" }, { deliveryId: "asc" }],
      take: Math.max(1, Math.min(limit, 1000)),
    });
    return rows.map((row) => this.toDeliveryRecord(row));
  }

  async supersedeOpenDeliveriesForPull(
    workspaceId: string,
    repositoryId: number,
    pullNumber: number,
    headSha?: string,
  ): Promise<number> {
    if (!this.initialized) await this.init();
    const result = await this.prisma.gitHubDelivery.updateMany({
      where: {
        workspaceId,
        repositoryId,
        pullNumber,
        state: { in: ["held", "queued"] },
        ...(headSha !== undefined
          ? { headSha: { equals: headSha, mode: "insensitive" as const } }
          : {}),
      },
      data: { state: "superseded", updatedAt: new Date() },
    });
    return result.count;
  }

  async listUnpublishedGitHubDeliveries(
    limit = 20,
  ): Promise<GitHubDeliveryRecord[]> {
    if (!this.initialized) await this.init();
    const take = Math.max(1, Math.min(limit, 1000));
    // Outcome-not-null is pushed into SQL (MEDIUM-4 review): exclude
    // BOTH null representations — SQL NULL (DbNull, absent outcome)
    // and JSON 'null' (JsonNull, outcome explicitly nulled by patch
    // or redelivery-requeue) — before the LIMIT, so null-outcome rows
    // can never starve eligible publications. The in-memory filter
    // below stays as a belt-and-braces guard.
    const rows: DbDeliveryRow[] =
      await this.prisma.gitHubDelivery.findMany({
        where: {
          state: { in: ["completed", "failed"] },
          publishedAt: null,
          publishAttempts: { lt: MAX_GITHUB_ATTEMPTS },
          AND: [
            { outcome: { not: Prisma.DbNull } },
            { outcome: { not: Prisma.JsonNull } },
          ],
        },
        orderBy: [{ receivedAt: "asc" }, { deliveryId: "asc" }],
        take,
      });
    return rows
      .map((row) => this.toDeliveryRecord(row))
      .filter(
        (record) =>
          record.outcome !== null && record.outcome !== undefined,
      )
      .slice(0, take);
  }

  async updateGitHubDelivery(
    deliveryId: string,
    patch: GitHubDeliveryPatch,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const currentRow = await tx.gitHubDelivery.findUnique({
        where: { deliveryId },
      });
      if (currentRow === null) return null;
      const current = this.toDeliveryRecord(currentRow);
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
      const data: Prisma.GitHubDeliveryUpdateInput = {
        updatedAt: new Date(),
      };
      if (patch.state !== undefined) data.state = patch.state;
      if (patch.attempts !== undefined) data.attempts = patch.attempts;
      if (patch.lastErrorCode !== undefined) {
        data.lastErrorCode = patch.lastErrorCode;
      }
      if (patch.runId !== undefined) data.runId = patch.runId;
      if (patch.semanticKey !== undefined) {
        data.semanticKey = patch.semanticKey;
      }
      if (patch.effectiveConfig !== undefined) {
        // GitHubEffectiveConfigRecord is an interface (no implicit index
        // signature), so it needs the explicit InputJsonObject cast.
        data.effectiveConfig =
          patch.effectiveConfig === null
            ? Prisma.DbNull
            : (patch.effectiveConfig as unknown as Prisma.InputJsonObject);
      }
      if (patch.outcome !== undefined) {
        data.outcome =
          patch.outcome === null ? Prisma.DbNull : patch.outcome;
      }
      if (patch.checkRunId !== undefined) data.checkRunId = patch.checkRunId;
      if (patch.commentId !== undefined) data.commentId = patch.commentId;
      if (patch.publishedAt !== undefined) {
        data.publishedAt = dateOrNull(patch.publishedAt);
      }
      if (patch.publishAttempts !== undefined) {
        data.publishAttempts = patch.publishAttempts;
      }
      if (patch.annotationsSent !== undefined) {
        data.annotationsSent = patch.annotationsSent;
      }
      if (patch.headSha !== undefined) data.headSha = patch.headSha;
      if (patch.baseSha !== undefined) data.baseSha = patch.baseSha;
      if (patch.draft !== undefined) data.draft = patch.draft;
      const updated = await tx.gitHubDelivery.update({
        where: { deliveryId },
        data,
      });
      return this.toDeliveryRecord(updated);
    });
  }

  async claimDelivery(
    deliveryId: string,
    claimedBy: string,
    leaseExpiresAt: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.gitHubDelivery.findUnique({
        where: { deliveryId },
        select: { state: true, fenceToken: true },
      });
      if (
        current === null ||
        (current.state !== "queued" &&
          current.state !== "waiting-for-mirror")
      ) {
        return null;
      }
      const result = await tx.gitHubDelivery.updateMany({
        where: {
          deliveryId,
          state: current.state,
          fenceToken: current.fenceToken,
        },
        data: {
          state: "processing",
          attempts: { increment: 1 },
          claimedBy,
          leaseExpiresAt: dateOrNull(leaseExpiresAt),
          fenceToken: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (result.count === 0) return null;
      const updated = await tx.gitHubDelivery.findUnique({
        where: { deliveryId },
      });
      return updated === null ? null : this.toDeliveryRecord(updated);
    });
  }

  async heartbeatDelivery(
    deliveryId: string,
    claimedBy: string,
    fenceToken: number,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    if (!this.initialized) await this.init();
    const result = await this.prisma.gitHubDelivery.updateMany({
      where: {
        deliveryId,
        state: "processing",
        claimedBy,
        fenceToken,
      },
      data: {
        leaseExpiresAt: dateOrNull(leaseExpiresAt),
        updatedAt: new Date(),
      },
    });
    return result.count > 0;
  }

  async requeueExpiredDelivery(
    deliveryId: string,
    now: string,
  ): Promise<GitHubDeliveryRecord | null> {
    if (!this.initialized) await this.init();
    const nowDate = new Date(now);
    if (Number.isNaN(nowDate.getTime())) return null;
    return this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      const current = await tx.gitHubDelivery.findUnique({
        where: { deliveryId },
        select: {
          state: true,
          attempts: true,
          fenceToken: true,
          leaseExpiresAt: true,
        },
      });
      if (
        current === null ||
        current.state !== "processing" ||
        current.leaseExpiresAt === null ||
        current.leaseExpiresAt.getTime() > nowDate.getTime()
      ) {
        return null;
      }
      const exhausted = current.attempts >= MAX_GITHUB_ATTEMPTS;
      const result = await tx.gitHubDelivery.updateMany({
        where: {
          deliveryId,
          state: "processing",
          fenceToken: current.fenceToken,
          attempts: current.attempts,
          leaseExpiresAt: { lte: nowDate },
        },
        data: {
          state: exhausted ? "failed" : "queued",
          ...(exhausted ? { lastErrorCode: "interrupted-exhausted" } : {}),
          claimedBy: null,
          leaseExpiresAt: null,
          fenceToken: { increment: 1 },
          updatedAt: nowDate,
        },
      });
      if (result.count === 0) return null;
      const updated = await tx.gitHubDelivery.findUnique({
        where: { deliveryId },
      });
      return updated === null ? null : this.toDeliveryRecord(updated);
    });
  }

  // --- GitHub bindings ---

  private toBinding(row: DbBindingRow): GitHubBinding {
    return {
      githubRepositoryId: row.githubRepositoryId,
      apiRepositoryId: row.apiRepositoryId,
      workspaceId: row.workspaceId,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async putGitHubBinding(input: {
    workspaceId: string;
    githubRepositoryId: number;
    apiRepositoryId: string;
  }): Promise<GitHubBinding> {
    if (!this.initialized) await this.init();
    const now = new Date();
    const row = await this.prisma.gitHubBinding.upsert({
      where: {
        workspaceId_githubRepositoryId: {
          workspaceId: input.workspaceId,
          githubRepositoryId: input.githubRepositoryId,
        },
      },
      create: { ...input, createdAt: now },
      update: { apiRepositoryId: input.apiRepositoryId, createdAt: now },
    });
    return this.toBinding(row);
  }

  async listGitHubBindings(workspaceId: string): Promise<GitHubBinding[]> {
    if (!this.initialized) await this.init();
    const rows: DbBindingRow[] =
      await this.prisma.gitHubBinding.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "asc" }, { githubRepositoryId: "asc" }],
    });
    return rows.map((row) => this.toBinding(row));
  }

  async getGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<GitHubBinding | null> {
    if (!this.initialized) await this.init();
    const row = await this.prisma.gitHubBinding.findUnique({
      where: {
        workspaceId_githubRepositoryId: { workspaceId, githubRepositoryId },
      },
    });
    return row === null ? null : this.toBinding(row);
  }

  async deleteGitHubBinding(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<boolean> {
    if (!this.initialized) await this.init();
    const result = await this.prisma.gitHubBinding.deleteMany({
      where: { workspaceId, githubRepositoryId },
    });
    return result.count > 0;
  }

  // --- Recovery (ADR-035 A3: Postgres boot recovery is a no-op) ---

  async recoverInterruptedRuns(
    _workspaceId: string,
  ): Promise<{ recovered: number; corrupt: number }> {
    return { recovered: 0, corrupt: 0 };
  }

  async recoverGitHubDeliveries(): Promise<{
    recovered: number;
    pruned: number;
    exhausted: number;
  }> {
    return { recovered: 0, pruned: 0, exhausted: 0 };
  }

  // --- File-store migration (ADR-035 R-C/A5) ---

  /**
   * One-way, restart-safe import of a quiesced file store (P8-2).
   * The caller must have stopped the API/worker against the source
   * (authoritative precondition); the store.lock probe below is only
   * a race guard. Dry-run performs no writes on either side (and
   * never calls init(), which would mint a random workspace).
   * Conflicts/corruption abort before any write with a manifest
   * conflict list; artifact bytes are hash-verified at the source,
   * published wx-style, and re-verified at the destination before
   * any database row is written. Re-runs converge idempotently.
   */
  async migrateFromFileStore(
    sourceDir: string,
    options: { dryRun: boolean },
  ): Promise<FileStoreMigrationManifest> {
    const dryRun = options.dryRun;
    const conflicts: MigrationConflict[] = [];
    const fail = (entity: string, key: string, reason: string): void => {
      conflicts.push({ entity, key, reason });
    };
    const counts: FileStoreMigrationCounts = {
      tokens: 0,
      repositories: 0,
      runs: 0,
      runEvents: 0,
      artifacts: 0,
      deliveries: 0,
      bindings: 0,
      outboxSeeded: 0,
    };
    const manifest = (
      applied: boolean,
      verified: boolean,
      targetCountsAfter: FileStoreMigrationCounts | null,
    ): FileStoreMigrationManifest => ({
      dryRun,
      applied,
      verified,
      counts: { ...counts },
      targetCountsAfter,
      conflicts: [...conflicts],
    });

    try {
      const lockText = await fs.readFile(
        path.join(sourceDir, "store.lock"),
        "utf8",
      );
      const lock = JSON.parse(lockText) as { pid?: unknown };
      if (
        typeof lock.pid === "number" &&
        migrationPidAlive(lock.pid)
      ) {
        fail("source", "store.lock", "source-in-use");
        return manifest(false, false, null);
      }
    } catch {
      // Absent/stale lock file: proceed (per-mutation locks are
      // transient; a leftover means a crashed holder).
    }

    const readJson = async <T>(
      rel: string,
      schema: z.ZodType<T>,
    ): Promise<T | null> => {
      try {
        const file = path.join(sourceDir, rel);
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > MIGRATION_FILE_CAP_BYTES) {
          throw new Error("cap");
        }
        const text = await fs.readFile(file, "utf8");
        return schema.parse(JSON.parse(text) as unknown);
      } catch {
        fail("source", rel, "corrupt-source-record");
        return null;
      }
    };

    const meta = await readJson("server.json", ServerMetaSchema);
    const tokensFile = await readJson("tokens.json", TokensFileSchema);
    const reposFile = await readJson(
      "repositories.json",
      RepositoriesFileSchema,
    );
    const deliveriesFile = await readJson(
      "github-deliveries.json",
      DeliveriesFileSchema,
    );
    const bindingsFile = await readJson(
      "github-bindings.json",
      BindingsFileSchema,
    );
    let cursorKey: string | null = null;
    try {
      const text = (
        await fs.readFile(path.join(sourceDir, "cursor.key"), "utf8")
      ).trim();
      if (!/^[a-f0-9]{64}$/u.test(text)) throw new Error("cursor");
      cursorKey = text;
    } catch {
      fail("source", "cursor.key", "corrupt-source-record");
    }

    const runRecords: RunRecord[] = [];
    let runFiles: string[] = [];
    try {
      runFiles = (await fs.readdir(path.join(sourceDir, "runs")))
        .filter((name) => name.endsWith(".json"))
        .sort();
    } catch {
      runFiles = [];
    }
    for (const file of runFiles) {
      const record = await readJson(path.join("runs", file), RunRecordSchema);
      if (record !== null) runRecords.push(record);
    }

    if (
      meta === null ||
      tokensFile === null ||
      reposFile === null ||
      deliveriesFile === null ||
      bindingsFile === null ||
      cursorKey === null ||
      conflicts.length > 0
    ) {
      return manifest(false, false, null);
    }
    const sourceWorkspaceId = meta.workspaceId;
    const checkWorkspace = (
      entity: string,
      records: ReadonlyArray<{ workspaceId: string }>,
    ): void => {
      for (const record of records) {
        if (record.workspaceId !== sourceWorkspaceId) {
          fail(entity, "workspace", "workspace-mismatch");
        }
      }
    };
    checkWorkspace("token", tokensFile.tokens);
    checkWorkspace("repository", reposFile.repositories);
    checkWorkspace("run", runRecords);
    checkWorkspace("delivery", deliveriesFile.records);
    checkWorkspace("binding", bindingsFile.bindings);
    if (conflicts.length > 0) return manifest(false, false, null);

    counts.tokens = tokensFile.tokens.length;
    counts.repositories = reposFile.repositories.length;
    counts.runs = runRecords.length;
    counts.runEvents = runRecords.reduce(
      (sum, record) => sum + record.events.length,
      0,
    );
    counts.deliveries = deliveriesFile.records.length;
    counts.bindings = bindingsFile.bindings.length;

    const artifactRefs: Array<{
      runId: string;
      kind: "impact" | "change";
    }> = [];
    for (const run of runRecords) {
      for (const kind of ["impact", "change"] as const) {
        const rel = path.join("reports", run.id, `${kind}.json`);
        const exists = await fs
          .stat(path.join(sourceDir, rel))
          .then((stat) => stat.isFile())
          .catch(() => false);
        if (exists) {
          artifactRefs.push({ runId: run.id, kind });
        } else if (run.status === "completed") {
          fail("artifact", `${run.id}/${kind}`, "missing-completed-artifact");
        }
      }
    }
    counts.artifacts = artifactRefs.length;
    const runSeedIds = runRecords
      .filter(
        (record) =>
          record.status === "queued" || record.status === "running",
      )
      .map((record) => record.id);
    const deliverySeedIds = deliveriesFile.records
      .filter(
        (record) =>
          record.state === "queued" ||
          record.state === "processing" ||
          record.state === "waiting-for-mirror" ||
          record.state === "held",
      )
      .map((record) => record.deliveryId);
    counts.outboxSeeded = runSeedIds.length + deliverySeedIds.length;
    if (conflicts.length > 0) return manifest(false, false, null);

    // --- Target preconditions + content-conflict scan (read-only) ---
    const targetMeta = await this.prisma.serverMeta.findUnique({
      where: { id: 1 },
    });
    if (
      targetMeta !== null &&
      targetMeta.workspaceId !== sourceWorkspaceId
    ) {
      fail("workspace", "target", "target-workspace-mismatch");
    }
    if (
      targetMeta !== null &&
      targetMeta.workspaceId === sourceWorkspaceId &&
      targetMeta.cursorKey !== cursorKey
    ) {
      fail("workspace", "cursor-key", "cursor-key-mismatch");
    }

    const targetTokens = await this.prisma.tokenRecord.findMany({
      where: {
        tokenId: { in: tokensFile.tokens.map((t) => t.tokenId) },
      },
    });
    const targetRepos = await this.prisma.repositoryRecord.findMany({
      where: { workspaceId: sourceWorkspaceId },
    });
    const targetRuns = await this.prisma.analysisRun.findMany({
      where: { id: { in: runRecords.map((r) => r.id) } },
      select: {
        id: true,
        workspaceId: true,
        apiRepositoryId: true,
        status: true,
        base: true,
        head: true,
        requestHash: true,
        idempotencyKeyHash: true,
      },
    });
    const targetRunsByIdem = await this.prisma.analysisRun.findMany({
      where: {
        workspaceId: sourceWorkspaceId,
        idempotencyKeyHash: {
          in: runRecords.map((r) => r.idempotencyKeyHash),
        },
      },
      select: { id: true, idempotencyKeyHash: true, requestHash: true },
    });
    const targetAllRunIds = await this.prisma.analysisRun.findMany({
      where: { workspaceId: sourceWorkspaceId },
      select: { id: true },
    });
    const targetDeliveries = await this.prisma.gitHubDelivery.findMany({
      where: {
        deliveryId: {
          in: deliveriesFile.records.map((d) => d.deliveryId),
        },
      },
      select: {
        deliveryId: true,
        workspaceId: true,
        repositoryId: true,
        pullNumber: true,
        baseSha: true,
        headSha: true,
        semanticKey: true,
      },
    });
    const targetAllDeliveryIds = await this.prisma.gitHubDelivery.findMany(
      {
        where: { workspaceId: sourceWorkspaceId },
        select: { deliveryId: true },
      },
    );
    const targetBindings = await this.prisma.gitHubBinding.findMany({
      where: { workspaceId: sourceWorkspaceId },
    });

    const tokenById = new Map(
      targetTokens.map((row) => [row.tokenId, row]),
    );
    for (const token of tokensFile.tokens) {
      const existing = tokenById.get(token.tokenId);
      if (
        existing !== undefined &&
        (existing.secretHash !== token.secretHash ||
          existing.workspaceId !== token.workspaceId ||
          iso(existing.expiresAt) !== token.expiresAt ||
          iso(existing.revokedAt) !== token.revokedAt ||
          existing.scopes.join(",") !== token.scopes.join(","))
      ) {
        fail("token", token.tokenId, "content-conflict");
      }
    }
    const repoById = new Map(targetRepos.map((row) => [row.id, row]));
    const repoByKey = new Map(
      targetRepos.map((row) => [row.canonicalKey, row]),
    );
    for (const repo of reposFile.repositories) {
      const byId = repoById.get(repo.id);
      if (
        byId !== undefined &&
        (byId.canonicalKey !== repo.canonicalKey ||
          byId.canonicalPath !== repo.canonicalPath ||
          byId.gitRepositoryId !== repo.gitRepositoryId)
      ) {
        fail("repository", repo.id, "content-conflict");
      }
      const byKey = repoByKey.get(repo.canonicalKey);
      if (byKey !== undefined && byKey.id !== repo.id) {
        fail("repository", repo.canonicalKey, "key-conflict");
      }
    }
    const sourceRepoIds = new Set(reposFile.repositories.map((r) => r.id));
    if (targetRepos.some((row) => !sourceRepoIds.has(row.id))) {
      fail("repository", "target", "target-superset");
    }

    const runById = new Map(targetRuns.map((row) => [row.id, row]));
    const terminalStatuses = new Set(["completed", "failed", "cancelled"]);
    for (const run of runRecords) {
      const existing = runById.get(run.id);
      if (
        existing !== undefined &&
        (existing.requestHash !== run.requestHash ||
          existing.idempotencyKeyHash !== run.idempotencyKeyHash ||
          existing.apiRepositoryId !== run.apiRepositoryId ||
          existing.base !== run.base ||
          existing.head !== run.head ||
          existing.workspaceId !== run.workspaceId)
      ) {
        fail("run", run.id, "content-conflict");
      } else if (
        existing !== undefined &&
        terminalStatuses.has(existing.status) &&
        (run.status === "queued" || run.status === "running")
      ) {
        fail("run", run.id, "target-terminal-conflict");
      }
    }
    const runByIdem = new Map(
      targetRunsByIdem.map((row) => [row.idempotencyKeyHash, row]),
    );
    for (const run of runRecords) {
      const existing = runByIdem.get(run.idempotencyKeyHash);
      if (existing !== undefined && existing.id !== run.id) {
        fail(
          "run",
          run.idempotencyKeyHash,
          existing.requestHash !== run.requestHash
            ? "content-conflict"
            : "idempotency-conflict",
        );
      }
    }
    const sourceRunIds = new Set(runRecords.map((r) => r.id));
    if (targetAllRunIds.some((row) => !sourceRunIds.has(row.id))) {
      fail("run", "target", "target-superset");
    }

    const deliveryById = new Map(
      targetDeliveries.map((row) => [row.deliveryId, row]),
    );
    for (const delivery of deliveriesFile.records) {
      const existing = deliveryById.get(delivery.deliveryId);
      if (
        existing !== undefined &&
        (existing.workspaceId !== delivery.workspaceId ||
          existing.repositoryId !== delivery.repositoryId ||
          existing.pullNumber !== delivery.pullNumber ||
          existing.baseSha.toLowerCase() !==
            delivery.baseSha.toLowerCase() ||
          existing.headSha.toLowerCase() !==
            delivery.headSha.toLowerCase() ||
          existing.semanticKey !== delivery.semanticKey)
      ) {
        fail("delivery", delivery.deliveryId, "content-conflict");
      }
    }
    const sourceDeliveryIds = new Set(
      deliveriesFile.records.map((d) => d.deliveryId),
    );
    if (
      targetAllDeliveryIds.some(
        (row) => !sourceDeliveryIds.has(row.deliveryId),
      )
    ) {
      fail("delivery", "target", "target-superset");
    }

    const bindingByKey = new Map(
      targetBindings.map((row) => [
        `${row.workspaceId}:${row.githubRepositoryId}`,
        row,
      ]),
    );
    for (const binding of bindingsFile.bindings) {
      const existing = bindingByKey.get(
        `${binding.workspaceId}:${binding.githubRepositoryId}`,
      );
      if (
        existing !== undefined &&
        existing.apiRepositoryId !== binding.apiRepositoryId
      ) {
        fail(
          "binding",
          `${binding.workspaceId}:${binding.githubRepositoryId}`,
          "content-conflict",
        );
      }
    }
    if (conflicts.length > 0) return manifest(false, false, null);

    // --- Artifact publish + destination verification ---
    if (!(this.artifacts instanceof FileArtifactStore)) {
      throw configError(
        "File-store migration requires the file artifact store.",
      );
    }
    const artifactDir = this.artifacts.dir;
    const published: Array<{
      runId: string;
      kind: "impact" | "change";
      sha256: string;
      byteLength: number;
    }> = [];
    for (const ref of artifactRefs) {
      const sourceFile = path.join(
        sourceDir,
        "reports",
        ref.runId,
        `${ref.kind}.json`,
      );
      let bytes: Buffer;
      try {
        const stat = await fs.stat(sourceFile);
        if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) {
          throw new Error("cap");
        }
        bytes = await fs.readFile(sourceFile);
      } catch {
        fail("artifact", `${ref.runId}/${ref.kind}`, "corrupt-source-record");
        return manifest(false, false, null);
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (dryRun) {
        published.push({
          runId: ref.runId,
          kind: ref.kind,
          sha256: hash,
          byteLength: bytes.byteLength,
        });
        continue;
      }
      const destFile = path.join(
        artifactDir,
        "reports",
        ref.runId,
        `${ref.kind}.json`,
      );
      await fs.mkdir(path.dirname(destFile), { recursive: true });
      const existingBytes = await fs
        .readFile(destFile)
        .catch(() => null);
      if (existingBytes === null) {
        const handle = await fs.open(destFile, "wx", 0o600);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } else if (
        createHash("sha256").update(existingBytes).digest("hex") !== hash
      ) {
        fail(
          "artifact",
          `${ref.runId}/${ref.kind}`,
          "destination-hash-mismatch",
        );
        return manifest(false, false, null);
      }
      const destNow = await fs.readFile(destFile);
      if (createHash("sha256").update(destNow).digest("hex") !== hash) {
        fail(
          "artifact",
          `${ref.runId}/${ref.kind}`,
          "destination-hash-mismatch",
        );
        return manifest(false, false, null);
      }
      published.push({
        runId: ref.runId,
        kind: ref.kind,
        sha256: hash,
        byteLength: bytes.byteLength,
      });
    }
    if (dryRun) return manifest(false, true, null);

    // --- Database writes (single transaction) ---
    await this.prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as PrismaClient;
      await tx.serverMeta.upsert({
        where: { id: 1 },
        create: {
          id: 1,
          workspaceId: sourceWorkspaceId,
          cursorKey: cursorKey as string,
        },
        update: {
          workspaceId: sourceWorkspaceId,
          cursorKey: cursorKey as string,
        },
      });
      for (const token of tokensFile.tokens) {
        const data = {
          workspaceId: token.workspaceId,
          secretHash: token.secretHash,
          scopes: [...token.scopes],
          label: token.label,
          createdAt: new Date(token.createdAt),
          expiresAt: dateOrNull(token.expiresAt),
          revokedAt: dateOrNull(token.revokedAt),
        };
        await tx.tokenRecord.upsert({
          where: { tokenId: token.tokenId },
          create: { tokenId: token.tokenId, ...data },
          update: data,
        });
      }
      for (const repo of reposFile.repositories) {
        const data = {
          workspaceId: repo.workspaceId,
          canonicalPath: repo.canonicalPath,
          canonicalKey: repo.canonicalKey,
          gitRepositoryId: repo.gitRepositoryId,
          displayName: repo.displayName,
          createdAt: new Date(repo.createdAt),
        };
        await tx.repositoryRecord.upsert({
          where: { id: repo.id },
          create: { id: repo.id, ...data },
          update: data,
        });
      }
      for (const run of runRecords) {
        const remapRunning = run.status === "running";
        const data = {
          workspaceId: run.workspaceId,
          apiRepositoryId: run.apiRepositoryId,
          gitRepositoryId: run.gitRepositoryId,
          status: remapRunning ? "queued" : run.status,
          base: run.base,
          head: run.head,
          worktree: run.worktree,
          comparison: run.comparison,
          includeUntracked: run.includeUntracked,
          requestHash: run.requestHash,
          idempotencyKeyHash: run.idempotencyKeyHash,
          createdAt: new Date(run.createdAt),
          startedAt: remapRunning ? null : dateOrNull(run.startedAt),
          completedAt: dateOrNull(run.completedAt),
          analysisId: run.analysisId,
          errorCode: run.errorCode,
          partial: run.partial,
          summary: run.summary ?? Prisma.DbNull,
          effectiveScanConfig:
            run.effectiveScanConfig == null
              ? Prisma.DbNull
              : run.effectiveScanConfig,
          claimedBy: remapRunning ? null : (run.claimedBy ?? null),
          leaseExpiresAt: remapRunning
            ? null
            : dateOrNull(run.leaseExpiresAt),
          fenceToken: run.fenceToken ?? 0,
          attempts: run.attempts ?? 0,
          cancelRequestedAt: dateOrNull(run.cancelRequestedAt),
          deadLetterAt: dateOrNull(run.deadLetterAt),
          nextEventSeq: Math.max(
            run.nextEventSeq,
            (run.events[run.events.length - 1]?.seq ?? 0) + 1,
          ),
        };
        await tx.analysisRun.upsert({
          where: { id: run.id },
          create: { id: run.id, ...data },
          update: data,
        });
      }
      const eventRows = runRecords.flatMap((run) =>
        run.events.map((event) => ({
          runId: run.id,
          seq: event.seq,
          type: event.type,
          timestamp: new Date(event.timestamp),
          stage: event.stage ?? null,
          stageIndex: event.stageIndex ?? null,
          stageCount: event.stageCount ?? null,
          code: event.code ?? null,
        })),
      );
      if (eventRows.length > 0) {
        await tx.runEvent.createMany({
          data: eventRows,
          skipDuplicates: true,
        });
      }
      for (const artifact of published) {
        const data = {
          storageKey: `reports/${artifact.runId}/${artifact.kind}.json`,
          sha256: artifact.sha256,
          byteLength: artifact.byteLength,
          schemaVersion: 1,
        };
        await tx.artifactRecord.upsert({
          where: {
            runId_kind: { runId: artifact.runId, kind: artifact.kind },
          },
          create: {
            runId: artifact.runId,
            kind: artifact.kind,
            ...data,
          },
          update: data,
        });
      }
      for (const delivery of deliveriesFile.records) {
        const remapProcessing = delivery.state === "processing";
        const data = {
          workspaceId: delivery.workspaceId,
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          pullNumber: delivery.pullNumber,
          action: delivery.action,
          draft: delivery.draft,
          baseSha: delivery.baseSha,
          headSha: delivery.headSha,
          baseRepositoryId: delivery.baseRepositoryId,
          headRepositoryId: delivery.headRepositoryId,
          state: remapProcessing ? "queued" : delivery.state,
          attempts: delivery.attempts,
          lastErrorCode: delivery.lastErrorCode,
          runId: delivery.runId,
          semanticKey: delivery.semanticKey,
          effectiveConfig:
            delivery.effectiveConfig == null
              ? Prisma.DbNull
              : delivery.effectiveConfig,
          outcome:
            delivery.outcome == null ? Prisma.DbNull : delivery.outcome,
          checkRunId: delivery.checkRunId ?? null,
          commentId: delivery.commentId ?? null,
          publishedAt: dateOrNull(delivery.publishedAt),
          publishAttempts: delivery.publishAttempts ?? 0,
          annotationsSent: delivery.annotationsSent ?? 0,
          claimedBy: remapProcessing
            ? null
            : (delivery.claimedBy ?? null),
          leaseExpiresAt: remapProcessing
            ? null
            : dateOrNull(delivery.leaseExpiresAt),
          fenceToken: delivery.fenceToken ?? 0,
          nextRetryAt: dateOrNull(delivery.nextRetryAt),
          receivedAt: new Date(delivery.receivedAt),
          updatedAt: new Date(delivery.updatedAt),
        };
        await tx.gitHubDelivery.upsert({
          where: { deliveryId: delivery.deliveryId },
          create: { deliveryId: delivery.deliveryId, ...data },
          update: data,
        });
      }
      for (const binding of bindingsFile.bindings) {
        await tx.gitHubBinding.upsert({
          where: {
            workspaceId_githubRepositoryId: {
              workspaceId: binding.workspaceId,
              githubRepositoryId: binding.githubRepositoryId,
            },
          },
          create: {
            workspaceId: binding.workspaceId,
            githubRepositoryId: binding.githubRepositoryId,
            apiRepositoryId: binding.apiRepositoryId,
            createdAt: new Date(binding.createdAt),
          },
          update: {
            apiRepositoryId: binding.apiRepositoryId,
            createdAt: new Date(binding.createdAt),
          },
        });
      }
      for (const runId of runSeedIds) {
        await tx.outboxEvent.upsert({
          where: {
            aggregateType_aggregateId_jobKind: {
              aggregateType: "analysis-run",
              aggregateId: runId,
              jobKind: "analysis",
            },
          },
          create: {
            workspaceId: sourceWorkspaceId,
            aggregateType: "analysis-run",
            aggregateId: runId,
            jobKind: "analysis",
            payload: { runId, workspaceId: sourceWorkspaceId },
          },
          update: {},
        });
      }
      for (const deliveryId of deliverySeedIds) {
        await tx.outboxEvent.upsert({
          where: {
            aggregateType_aggregateId_jobKind: {
              aggregateType: "github-delivery",
              aggregateId: deliveryId,
              jobKind: "github",
            },
          },
          create: {
            workspaceId: sourceWorkspaceId,
            aggregateType: "github-delivery",
            aggregateId: deliveryId,
            jobKind: "github",
            payload: { deliveryId, workspaceId: sourceWorkspaceId },
          },
          update: {},
        });
      }
    });

    const runIds = runRecords.map((r) => r.id);
    const targetCountsAfter: FileStoreMigrationCounts = {
      tokens: await this.prisma.tokenRecord.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
      repositories: await this.prisma.repositoryRecord.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
      runs: await this.prisma.analysisRun.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
      runEvents: await this.prisma.runEvent.count({
        where: { runId: { in: runIds } },
      }),
      artifacts: await this.prisma.artifactRecord.count({
        where: { runId: { in: runIds } },
      }),
      deliveries: await this.prisma.gitHubDelivery.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
      bindings: await this.prisma.gitHubBinding.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
      outboxSeeded: await this.prisma.outboxEvent.count({
        where: { workspaceId: sourceWorkspaceId },
      }),
    };
    const verified =
      targetCountsAfter.tokens === counts.tokens &&
      targetCountsAfter.repositories === counts.repositories &&
      targetCountsAfter.runs === counts.runs &&
      targetCountsAfter.runEvents === counts.runEvents &&
      targetCountsAfter.artifacts === counts.artifacts &&
      targetCountsAfter.deliveries === counts.deliveries &&
      targetCountsAfter.bindings === counts.bindings &&
      targetCountsAfter.outboxSeeded === counts.outboxSeeded;
    if (!verified) {
      fail("verification", "counts", "count-mismatch");
    }
    return manifest(true, verified, targetCountsAfter);
  }
}

export interface MigrationConflict {
  entity: string;
  key: string;
  reason: string;
}

export interface FileStoreMigrationCounts {
  tokens: number;
  repositories: number;
  runs: number;
  runEvents: number;
  artifacts: number;
  deliveries: number;
  bindings: number;
  outboxSeeded: number;
}

export interface FileStoreMigrationManifest {
  dryRun: boolean;
  applied: boolean;
  verified: boolean;
  counts: FileStoreMigrationCounts;
  targetCountsAfter: FileStoreMigrationCounts | null;
  conflicts: MigrationConflict[];
}

const MIGRATION_FILE_CAP_BYTES = 16 * 1024 * 1024;

const TokensFileSchema = z.strictObject({
  version: z.literal(1),
  tokens: z.array(TokenRecordSchema).max(1000),
});

const RepositoriesFileSchema = z.strictObject({
  version: z.literal(1),
  repositories: z.array(RepositoryRecordSchema).max(10_000),
});

const DeliveriesFileSchema = z.strictObject({
  version: z.literal(1),
  records: z.array(GitHubDeliveryRecordSchema).max(10_000),
});

const BindingsFileSchema = z.strictObject({
  version: z.literal(1),
  bindings: z.array(GitHubBindingSchema).max(10_000),
});

function migrationPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
