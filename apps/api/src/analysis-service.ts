import { isChangeImpactError } from "@changeimpact/core";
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
  type FileServerStore,
  type RunRecord,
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
export class AnalysisService {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly subscribers = new Map<string, Set<SseSubscriber>>();

  constructor(
    private readonly store: FileServerStore,
    private readonly maxConcurrent: number,
    private readonly audit: (event: Record<string, unknown>) => void,
  ) {}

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

  /** Fire-and-forget enqueue; execution errors are captured on the run. */
  enqueue(record: RunRecord, canonicalPath: string): void {
    void this.execute(record, canonicalPath).catch((error: unknown) => {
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
  ): Promise<SseEventRecord> {
    const stored = await this.store.appendEvent(workspaceId, runId, event);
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
  ): Promise<void> {
    const release = await this.acquire();
    try {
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

      const onStage = async (stage: AnalysisStage): Promise<void> => {
        await this.emit(record.workspaceId, record.id, {
          type: "stage",
          stage,
          stageIndex: ANALYSIS_STAGES.indexOf(stage),
          stageCount: ANALYSIS_STAGES.length,
        });
      };

      const result = await runChangeAnalysis({
        root: canonicalPath,
        base: fresh.base,
        head: fresh.worktree ? "WORKING_TREE" : (fresh.head ?? "HEAD"),
        comparison: fresh.comparison,
        ...(fresh.includeUntracked
          ? { gitConfig: { includeUntracked: true } }
          : {}),
        onStage,
      });
      const reports = buildAnalysisReports(result);
      await this.store.saveReports(
        fresh.id,
        stringifyImpactReport(reports.impactReport),
        stringifyChangeReport(reports.changeReport),
      );
      const scan = reports.impactReport.scan;
      // Terminal event persisted BEFORE the completed transition (review
      // MEDIUM-LOW): a terminal snapshot never lacks its done event.
      await this.emit(record.workspaceId, record.id, { type: "done" });
      await this.store.transitionRun(record.workspaceId, record.id, "completed", {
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
      });
      this.audit({
        event: "analysis.completed",
        runId: record.id,
        analysisId: result.analysisId,
      });
    } catch (error) {
      const code = isChangeImpactError(error)
        ? error.code
        : error instanceof ServerStoreError
          ? error.code
          : "E_ANALYSIS";
      try {
        await this.emit(record.workspaceId, record.id, {
          type: "error",
          code,
        });
        await this.store.transitionRun(record.workspaceId, record.id, "failed", {
          completedAt: new Date().toISOString(),
          errorCode: code,
        });
      } catch {
        // Already terminal (e.g. cancelled mid-flight race): audit only.
      }
      this.audit({
        event: "analysis.failed",
        runId: record.id,
        code,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      release();
    }
  }
}
