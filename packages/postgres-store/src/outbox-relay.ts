import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { PostgresServerStore } from "./postgres-store.js";

/**
 * Transactional-outbox relay (ADR-035 R-D/A1/A7): polls unpublished
 * outbox rows, publishes each to BullMQ, then stamps it published.
 * Runs in both the API and worker processes — any process may relay,
 * so work created while the API is down still reaches the queue.
 * The database remains authoritative: duplicate publishes are made
 * harmless by attempt-scoped jobIds (per outbox row) and by the
 * worker-side claim CAS.
 */

export const ANALYSIS_QUEUE = "analysis";
export const GITHUB_QUEUE = "github";
/** Scanner + retention jobs consumed by every worker (P8-6 review). */
export const SCHEDULER_QUEUE = "scheduler";

export function createRedisConnection(url: string): Redis {
  // BullMQ requires maxRetriesPerRequest: null for blocking commands.
  return new Redis(url, { maxRetriesPerRequest: null });
}

export interface OutboxRelayOptions {
  intervalMs?: number;
  batchSize?: number;
  onError?: (error: unknown) => void;
  /** Called after each batch with the remaining unpublished count. */
  onLag?: (unpublished: number) => void;
}

export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<number> | null = null;
  private readonly queues = new Map<string, Queue>();

  constructor(
    private readonly store: PostgresServerStore,
    private readonly connection: Redis,
    private readonly options: OutboxRelayOptions = {},
  ) {}

  private queueFor(jobKind: string): Queue {
    const existing = this.queues.get(jobKind);
    if (existing !== undefined) return existing;
    const queue = new Queue(
      jobKind === "github" ? GITHUB_QUEUE : ANALYSIS_QUEUE,
      { connection: this.connection },
    );
    this.queues.set(jobKind, queue);
    return queue;
  }

  /** Publish one batch; returns how many rows were stamped published. */
  async relayOnce(): Promise<number> {
    if (this.inflight !== null) return this.inflight;
    this.inflight = this.relayBatch().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async relayBatch(): Promise<number> {
    const rows = await this.store.fetchUnpublishedOutbox(
      this.options.batchSize ?? 100,
    );
    let published = 0;
    let firstError: unknown = null;
    for (const row of rows) {
      const data =
        row.jobKind === "github"
          ? {
              kind: "delivery" as const,
              deliveryId: row.aggregateId,
              workspaceId: row.workspaceId,
            }
          : {
              kind: "analysis" as const,
              runId: row.aggregateId,
              workspaceId: row.workspaceId,
            };
      try {
        await this.queueFor(row.jobKind).add(row.jobKind, data, {
          jobId: `${row.aggregateId}-${row.id}`,
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 1000 },
        });
        if (await this.store.markOutboxPublished(row.id)) {
          published += 1;
        }
      } catch (error) {
        await this.store.incrementOutboxAttempts(row.id);
        firstError ??= error;
      }
    }
    if (firstError !== null) throw firstError;
    if (this.options.onLag !== undefined) {
      try {
        this.options.onLag(await this.store.countUnpublishedOutbox());
      } catch {
        // Lag reporting never fails the relay.
      }
    }
    return published;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.relayOnce().catch((error: unknown) => {
        this.options.onError?.(error);
      });
    }, this.options.intervalMs ?? 1000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflight !== null) {
      await this.inflight.catch(() => undefined);
    }
    for (const queue of this.queues.values()) {
      await queue.close().catch(() => undefined);
    }
    this.queues.clear();
    await this.connection.quit().catch(() => undefined);
  }
}
