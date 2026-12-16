import { createHash, randomUUID } from "node:crypto";
import {
  ChangeImpactError,
  isChangeImpactError,
  resolveScanConfig,
  type ScanConfigInput,
} from "@changeimpact/core";
import {
  ANALYSIS_STAGES,
  buildAnalysisReports,
  runChangeAnalysis,
  type AnalysisStage,
} from "@changeimpact/engine";
import {
  stringifyChangeReport,
  stringifyImpactReport,
} from "@changeimpact/report";
import {
  ServerStoreError,
  type LeaseFence,
  type RunRecord,
  type ServerStore,
  type SseEventRecord,
} from "@changeimpact/server-store";

export type SseSubscriber = (event: SseEventRecord) => void;

type AppendEventInput = {
  type: SseEventRecord["type"];
  stage?: string;
  stageIndex?: number;
  stageCount?: number;
  code?: string;
};

/**
 * In-process analysis execution (ADR-033 R-A/R-E): bounded-concurrency
 * semaphore around the public engine, persist-before-broadcast SSE
 * events, typed failure capture. No engine logic is duplicated here —
 * composition comes from `buildAnalysisReports` (shared with the CLI).
 */
export interface SubmitAnalysisInput {
  workspaceId: string;
  apiRepositoryId: string;
  gitRepositoryId: string;
  base: string;
  head: string;
  comparison?: "merge-base" | "direct" | undefined;
  includeUntracked?: boolean | undefined;
  requestHash: string;
  idempotencyKeyHash: string;
  canonicalPath: string;
  scanConfig?: ScanConfigInput | undefined;
  /**
   * When true, a prior run terminally failed with `interrupted`
   * (server restart recovery) is retried under a derived claim instead
   * of replaying the dead record. Only safe for commit-pinned inputs.
   */
  retryInterrupted?: boolean | undefined;
}

const LEASE_MS = 60_000;
const LEASE_LOST = Symbol("lease-lost");
const CANCELLED = Symbol("cancelled");

export class AnalysisService {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly subscribers = new Map<string, Set<SseSubscriber>>();
  private readonly completionWaiters = new Map<
    string,
    Array<(record: RunRecord) => void>
  >();

  constructor(
    private readonly store: ServerStore,
    private readonly maxConcurrent: number,
    private readonly audit: (event: Record<string, unknown>) => void,
    private readonly options: {
      queueMode?: boolean;
      /** Test seam: awaited before each stage's lease/cancel check. */
      stageBarrier?: (
        stage: AnalysisStage,
        runId: string,
      ) => Promise<void>;
    } = {},
  ) {}

  /**
   * Queue mode (PostgreSQL + worker, ADR-035 A1): execution happens
   * in the worker via the outbox/BullMQ path, so enqueue() is a
   * no-op and submit() only creates + waits (poll-based, works
   * cross-process). File mode keeps in-process execution.
   */
  private get queueMode(): boolean {
    return this.options.queueMode === true;
  }

  subscriberCount(runId: string): number {
    return this.subscribers.get(runId)?.size ?? 0;
  }

  subscribe(runId: string, subscriber: SseSubscriber): () => void {
    let set = this.subscribers.get(runId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(runId, set);
    }
    set.add(subscriber);
    return () => {
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(runId);
    };
  }

  /**
   * Idempotent submit with an awaitable completion (ADR-034 A3): creates
   * the run through the store's atomic claim; a replay never re-enqueues
   * (the queued→running CAS in execute is the second guard). Resolves
   * with the terminal record.
   */
  /**
   * Create-or-replay only (ADR-035 A1 split): no enqueue, no waiting.
   * In PostgreSQL mode the store transaction also writes the outbox
   * row the relay publishes; file-mode callers enqueue in-process.
   */
  async createRun(
    input: SubmitAnalysisInput,
  ): Promise<{ record: RunRecord; created: boolean }> {
    if (
      input.retryInterrupted === true &&
      (!/^[0-9a-f]{40}$/iu.test(input.base) ||
        !/^[0-9a-f]{40}$/iu.test(input.head))
    ) {
      throw new ChangeImpactError(
        "E_USAGE",
        "retryInterrupted requires explicit 40-hex base and head commits.",
      );
    }
    const claimInput = {
      workspaceId: input.workspaceId,
      apiRepositoryId: input.apiRepositoryId,
      gitRepositoryId: input.gitRepositoryId,
      base: input.base,
      head: input.head,
      worktree: false,
      comparison: input.comparison ?? "merge-base",
      includeUntracked: input.includeUntracked ?? false,
      requestHash: input.requestHash,
      idempotencyKeyHash: input.idempotencyKeyHash,
      effectiveScanConfig: resolveScanConfig(input.scanConfig ?? {}),
    };
    let { record, created } = await this.store.createRunIdempotent(claimInput);
    if (!created && input.retryInterrupted === true) {
      // Loop the derivation: a chained interruption (retry run itself
      // interrupted by another restart) derives from the latest dead
      // record, never replays it.
      for (let hop = 0; hop < 5 && !created; hop += 1) {
        const prior = await this.store.getRun(input.workspaceId, record.id);
        if (
          prior === null ||
          prior.status !== "failed" ||
          prior.errorCode !== "interrupted"
        ) {
          break;
        }
        const retryKey = createHash("sha256")
          .update(`${input.idempotencyKeyHash}:interrupted-retry:${prior.id}`, "utf8")
          .digest("hex");
        const retry = await this.store.createRunIdempotent({
          ...claimInput,
          idempotencyKeyHash: retryKey,
        });
        record = retry.record;
        created = retry.created;
      }
    }
    return { record, created };
  }

  async submit(input: SubmitAnalysisInput): Promise<RunRecord> {
    const { record, created } = await this.createRun(input);
    // Register the waiter BEFORE enqueueing and before any further
    // await, so a fast completion can never slip between registration
    // and the terminal re-check below (lost-wakeup fix, P7-3 review).
    let resolveWaiter!: (record: RunRecord) => void;
    const waiterPromise = new Promise<RunRecord>((resolve) => {
      resolveWaiter = resolve;
    });
    const list = this.completionWaiters.get(record.id) ?? [];
    list.push(resolveWaiter);
    this.completionWaiters.set(record.id, list);
    const deregister = (): void => {
      const current = this.completionWaiters.get(record.id);
      if (current !== undefined) {
        const next = current.filter((r) => r !== resolveWaiter);
        if (next.length === 0) this.completionWaiters.delete(record.id);
        else this.completionWaiters.set(record.id, next);
      }
    };
    if (created) {
      this.enqueue(record, input.canonicalPath, input.scanConfig);
    }
    // Polling backstop: notifyCompletion normally resolves the waiter,
    // but a transient store failure there must never strand the caller.
    // Poll the record until terminal; consecutive store errors beyond
    // the bound surface instead of hanging forever.
    let consecutiveErrors = 0;
    let consecutiveNulls = 0;
    try {
      for (;;) {
        let current: RunRecord | null;
        try {
          current = await this.store.getRun(input.workspaceId, record.id);
          consecutiveErrors = 0;
          if (current === null) {
            consecutiveNulls += 1;
            if (consecutiveNulls > 20) {
              throw new ChangeImpactError(
                "E_ANALYSIS",
                "Run record disappeared while waiting for completion.",
              );
            }
          } else {
            consecutiveNulls = 0;
          }
        } catch (error) {
          if (
            error instanceof ChangeImpactError &&
            error.code === "E_ANALYSIS"
          ) {
            throw error;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors > 20) throw error;
          current = null;
        }
        if (
          current !== null &&
          (current.status === "completed" ||
            current.status === "failed" ||
            current.status === "cancelled")
        ) {
          return current;
        }
        await Promise.race([
          waiterPromise.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 500)),
        ]);
      }
    } finally {
      deregister();
    }
  }

  /**
   * Manual dead-letter retry (ADR-035 R-E): derives a fresh run from
   * a terminally failed dead-letter record. Each invocation is a
   * distinct manual action (fresh idempotency derivation), enqueued
   * in file mode and outbox-driven in PostgreSQL mode.
   */
  async retryDeadLetter(
    record: RunRecord,
  ): Promise<{ record: RunRecord; created: boolean }> {
    if (record.worktree) {
      throw new ChangeImpactError(
        "E_USAGE",
        "Working-tree analyses cannot be retried.",
      );
    }
    // M4 review: resolve the repository BEFORE creating the run, so a
    // missing repository never strands a fresh queued run (file mode
    // has no FK backstop).
    const repo = await this.store.getRepository(
      record.workspaceId,
      record.apiRepositoryId,
    );
    if (repo === null) {
      throw new ChangeImpactError(
        "E_REPO_NOT_FOUND",
        "The repository is no longer registered.",
      );
    }
    const retryKey = createHash("sha256")
      .update(
        `manual-retry:${record.id}:${record.attempts ?? 0}:${randomUUID()}`,
        "utf8",
      )
      .digest("hex");
    const created = await this.store.createRunIdempotent({
      workspaceId: record.workspaceId,
      apiRepositoryId: record.apiRepositoryId,
      gitRepositoryId: record.gitRepositoryId,
      base: record.base,
      head: record.head,
      worktree: record.worktree,
      comparison: record.comparison,
      includeUntracked: record.includeUntracked,
      requestHash: record.requestHash,
      idempotencyKeyHash: retryKey,
      effectiveScanConfig:
        record.effectiveScanConfig ?? resolveScanConfig({}),
    });
    if (created.created) {
      this.enqueue(
        created.record,
        repo.canonicalPath,
        created.record.effectiveScanConfig ?? undefined,
      );
    }
    return created;
  }

  private async notifyCompletion(record: RunRecord): Promise<void> {
    // Fetch fresh first; only a terminal record releases waiters.
    // Capture+delete is one synchronous step after the fetch, and
    // submit() re-checks terminality after registering, so no wakeup
    // can be lost between the two.
    let terminal: RunRecord | null = null;
    for (let attempt = 0; attempt < 3 && terminal === null; attempt += 1) {
      try {
        const fresh = await this.store.getRun(record.workspaceId, record.id);
        if (
          fresh !== null &&
          (fresh.status === "completed" ||
            fresh.status === "failed" ||
            fresh.status === "cancelled")
        ) {
          terminal = fresh;
        }
      } catch {
        terminal = null;
      }
      if (terminal === null && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (terminal === null) return;
    const waiters = this.completionWaiters.get(record.id);
    if (waiters === undefined || waiters.length === 0) return;
    this.completionWaiters.delete(record.id);
    for (const resolve of waiters) resolve(terminal);
  }

  /** Fire-and-forget enqueue; execution errors are captured on the run. */
  enqueue(
    record: RunRecord,
    canonicalPath: string,
    scanConfig?: ScanConfigInput,
  ): void {
    if (this.queueMode) return;
    void this.execute(record, canonicalPath, scanConfig).catch((error: unknown) => {
      this.audit({
        event: "analysis.enqueue_error",
        runId: record.id,
        code:
          error instanceof ServerStoreError
            ? error.code
            : isChangeImpactError(error)
              ? error.code
              : "internal",
      });
    });
  }

  private async emit(
    workspaceId: string,
    runId: string,
    event: AppendEventInput,
    fence?: LeaseFence,
  ): Promise<SseEventRecord> {
    const stored = await this.store.appendEvent(
      workspaceId,
      runId,
      event,
      fence,
    );
    const set = this.subscribers.get(runId);
    if (set !== undefined) {
      for (const subscriber of [...set]) {
        try {
          subscriber(stored);
        } catch {
          // A broken subscriber never blocks execution or other clients.
        }
      }
    }
    return stored;
  }

  private async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return () => this.release();
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push(() => {
        this.active += 1;
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next !== undefined) next();
  }

  private async execute(
    record: RunRecord,
    canonicalPath: string,
    scanConfig?: ScanConfigInput,
  ): Promise<void> {
    let release: (() => void) | undefined;
    try {
      release = await this.acquire();
      const fresh = await this.store.getRun(record.workspaceId, record.id);
      if (fresh === null || fresh.status !== "queued") return;
      try {
        await this.store.transitionRun(record.workspaceId, record.id, "running", {
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        if (error instanceof ServerStoreError && error.code === "STORE_CONFLICT") {
          return; // cancelled while queued
        }
        throw error;
      }
      await this.runEngine(fresh, canonicalPath, scanConfig, undefined);
    } catch (error) {
      await this.failRun(record.workspaceId, record.id, error);
    } finally {
      release?.();
      await this.notifyCompletion(record);
    }
  }

  /**
   * Worker entry (ADR-035 A1): claim the run under a lease, then
   * execute it. Memory-only execution args are re-derived here:
   * canonicalPath from the repository record, scanConfig from the
   * persisted effective-config snapshot. False when the claim was
   * lost (already executed/cancelled elsewhere). Concurrency is
   * bounded by the queue worker, not the in-process semaphore.
   */
  async executeClaimedRun(
    workspaceId: string,
    runId: string,
    claimedBy: string,
  ): Promise<boolean> {
    const claimed = await this.store.claimRun(
      workspaceId,
      runId,
      claimedBy,
      new Date(Date.now() + LEASE_MS).toISOString(),
    );
    if (claimed === null) return false;
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      void this.store
        .heartbeatRun(
          workspaceId,
          runId,
          claimedBy,
          claimed.fenceToken ?? 0,
          new Date(Date.now() + LEASE_MS).toISOString(),
        )
        .then((ok) => {
          if (!ok) leaseLost = true;
        })
        .catch(() => {
          leaseLost = true;
        });
    }, 10_000);
    heartbeat.unref?.();
    const fence: LeaseFence = {
      claimedBy,
      fenceToken: claimed.fenceToken ?? 0,
    };
    try {
      if (
        claimed.cancelRequestedAt !== undefined &&
        claimed.cancelRequestedAt !== null
      ) {
        // L2 review: honour a pending cancel flag before starting the
        // engine at all.
        try {
          await this.emit(
            workspaceId,
            runId,
            { type: "error", code: "cancelled" },
            fence,
          );
          await this.store.transitionRun(
            workspaceId,
            runId,
            "cancelled",
            { completedAt: new Date().toISOString() },
            fence,
          );
        } catch {
          // Lease lost concurrently: audit only.
        }
        this.audit({ event: "analysis.cancelled", runId });
        return true;
      }
      const repo = await this.store.getRepository(
        workspaceId,
        claimed.apiRepositoryId,
      );
      if (repo === null) {
        await this.failRun(
          workspaceId,
          runId,
          new ChangeImpactError(
            "E_REPO_NOT_FOUND",
            "Run repository is no longer registered.",
          ),
          fence,
        );
        return true;
      }
      await this.runEngine(
        claimed,
        repo.canonicalPath,
        claimed.effectiveScanConfig ?? undefined,
        async () => {
          if (leaseLost) throw LEASE_LOST;
          const fresh = await this.store
            .getRun(workspaceId, runId)
            .catch(() => null);
          if (
            fresh !== null &&
            fresh.cancelRequestedAt !== undefined &&
            fresh.cancelRequestedAt !== null
          ) {
            throw CANCELLED;
          }
        },
        fence,
      );
      return true;
    } catch (error) {
      // L1 review: a fenced write that conflicts means the lease was
      // stolen between heartbeats — treat exactly like LEASE_LOST
      // instead of auditing a misleading failure.
      if (
        error === LEASE_LOST ||
        leaseLost ||
        (error instanceof ServerStoreError &&
          error.code === "STORE_CONFLICT")
      ) {
        this.audit({ event: "analysis.lease_lost", runId, claimedBy });
        return true;
      }
      if (error === CANCELLED) {
        try {
          await this.emit(
            workspaceId,
            runId,
            { type: "error", code: "cancelled" },
            fence,
          );
          await this.store.transitionRun(
            workspaceId,
            runId,
            "cancelled",
            { completedAt: new Date().toISOString() },
            fence,
          );
        } catch {
          // Lease may have been lost concurrently: audit only.
        }
        this.audit({ event: "analysis.cancelled", runId });
        return true;
      }
      await this.failRun(workspaceId, runId, error, fence);
      return true;
    } finally {
      clearInterval(heartbeat);
      await this.notifyCompletion(claimed);
    }
  }

  private async runEngine(
    fresh: RunRecord,
    canonicalPath: string,
    scanConfig: ScanConfigInput | undefined,
    onStageExtra: (() => Promise<void>) | undefined,
    fence?: LeaseFence,
  ): Promise<void> {
    const onStage = async (stage: AnalysisStage): Promise<void> => {
      await this.options.stageBarrier?.(stage, fresh.id);
      await onStageExtra?.();
      await this.emit(
        fresh.workspaceId,
        fresh.id,
        {
          type: "stage",
          stage,
          stageIndex: ANALYSIS_STAGES.indexOf(stage),
          stageCount: ANALYSIS_STAGES.length,
        },
        fence,
      );
    };
    const result = await runChangeAnalysis({
      root: canonicalPath,
      base: fresh.base,
      head: fresh.worktree ? "WORKING_TREE" : (fresh.head ?? "HEAD"),
      comparison: fresh.comparison,
      ...(fresh.includeUntracked
        ? { gitConfig: { includeUntracked: true } }
        : {}),
      ...(scanConfig !== undefined ? { scanConfig } : {}),
      onStage,
    });
    // Lease/cancel check after the final stage, before any writes.
    await onStageExtra?.();
    const reports = buildAnalysisReports(result);
    await this.store.saveReports(
      fresh.id,
      stringifyImpactReport(reports.impactReport),
      stringifyChangeReport(reports.changeReport),
      fence,
    );
    const scan = reports.impactReport.scan;
    // Terminal event persisted BEFORE the completed transition (review
    // MEDIUM-LOW): a terminal snapshot never lacks its done event.
    await this.emit(fresh.workspaceId, fresh.id, { type: "done" }, fence);
    await this.store.transitionRun(
      fresh.workspaceId,
      fresh.id,
      "completed",
      {
        completedAt: new Date().toISOString(),
        analysisId: result.analysisId,
        partial: scan.partial,
        summary: {
          findingCount: scan.findingCount,
          evidenceCount: scan.evidenceCount,
          gapCount: scan.gapCount,
          recommendationCount: scan.recommendationCount,
          testGapCount: scan.testGapCount,
          riskAssessmentCount: scan.riskAssessmentCount,
        },
      },
      fence,
    );
    this.audit({
      event: "analysis.completed",
      runId: fresh.id,
      analysisId: result.analysisId,
    });
  }

  private async failRun(
    workspaceId: string,
    runId: string,
    error: unknown,
    fence?: LeaseFence,
  ): Promise<void> {
    const code = isChangeImpactError(error)
      ? error.code
      : error instanceof ServerStoreError
        ? error.code
        : "E_ANALYSIS";
    try {
      await this.emit(
        workspaceId,
        runId,
        {
          type: "error",
          code,
        },
        fence,
      );
      await this.store.transitionRun(
        workspaceId,
        runId,
        "failed",
        {
          completedAt: new Date().toISOString(),
          errorCode: code,
        },
        fence,
      );
    } catch {
      // Already terminal (e.g. cancelled mid-flight race): audit only.
    }
    this.audit({
      event: "analysis.failed",
      runId,
      code,
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
}
