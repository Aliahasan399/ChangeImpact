import { randomUUID } from "node:crypto";
import { resolveScanConfig } from "@changeimpact/core";
import {
  GitHubRestClient,
  InstallationTokenManager,
  processDelivery,
  publishDelivery,
  GITHUB_POLICY_VERSION,
  type AnalysisRunOutcome,
  type DeliveryView,
  type EffectiveGitHubConfig,
  type GitHubDeploymentConfig,
  type GitHubWorkPorts,
  type ProcessOutcome,
} from "@changeimpact/github";
import { parseChangeReport, parseImpactReport } from "@changeimpact/report";
import { GitRepository } from "@changeimpact/git-intel";
import { isChangeImpactError } from "@changeimpact/core";
import type {
  GitHubDeliveryRecord,
  LeaseFence,
  ServerStore,
} from "@changeimpact/server-store";
import type { PostgresServerStore } from "@changeimpact/postgres-store";
import type { AnalysisService } from "./analysis-service.js";

/**
 * Bounded in-process webhook dispatcher (ADR-034 R-K/A7): claims queued
 * deliveries, drives the shared orchestrator with concrete adapters
 * (server-store inbox, token manager, REST client, AnalysisService),
 * retries waiting-for-mirror with backoff, and requeues retryable
 * failures up to the attempt bound. Single-process only — no queue
 * semantics are claimed beyond the durable inbox.
 */

const MAX_ATTEMPTS = 5;
const RETRYABLE_CODES = new Set([
  "github_network",
  "github_timeout",
  "github_rate_limited",
  "github_secondary_rate_limited",
  "github_api_error",
  "interrupted",
]);
const MISSING_COMMIT_CODES = new Set([
  "E_BASE_NOT_FOUND",
  "E_HEAD_NOT_FOUND",
]);
// Cumulative mirror-wait schedule across attempts 1..5 ≈ 22.5h (A1):
// waits happen before retries 2..5 and before final exhaustion.
const WAITING_DELAYS_MS = [
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  6 * 3_600_000,
  14 * 3_600_000,
];
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000];
const PUBLISH_DELAYS_MS = [2_000, 10_000, 30_000, 120_000, 300_000];
const MAX_PUBLISH_ATTEMPTS = 5;

export interface GitHubDispatcherOptions {
  fetchFn?: typeof fetch;
  maxConcurrent?: number;
  tickMs?: number;
}

/** Operator effective config (ADR-034 A2): env + defaults only. */
export function buildEffectiveConfig(
  github: GitHubDeploymentConfig,
): EffectiveGitHubConfig {
  return {
    failOn: github.failOn,
    prCommentMaxFindings: github.prCommentMaxFindings,
    scanConfig: resolveScanConfig(github.scanConfigInput ?? {}),
    policyVersion: GITHUB_POLICY_VERSION,
  };
}

/** Per-key async mutex (single-process serialization for upserts). */
export class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.chains.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === chained) this.chains.delete(key);
    }
  }
}

function toView(record: GitHubDeliveryRecord): DeliveryView {
  return {
    deliveryId: record.deliveryId,
    workspaceId: record.workspaceId,
    installationId: record.installationId,
    repositoryId: record.repositoryId,
    pullNumber: record.pullNumber,
    action: record.action,
    draft: record.draft,
    baseSha: record.baseSha,
    headSha: record.headSha,
    state: record.state,
    attempts: record.attempts,
    effectiveConfig: record.effectiveConfig ?? undefined,
  };
}

export class GitHubDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private active = 0;
  private ticking = false;
  private readonly inflight = new Set<string>();
  private readonly upsertMutex = new KeyedMutex();
  private readonly tokenManager: InstallationTokenManager;
  private readonly effectiveConfig: EffectiveGitHubConfig;
  private readonly maxConcurrent: number;
  private readonly tickMs: number;

  constructor(
    private readonly store: ServerStore,
    private readonly analysisService: AnalysisService,
    private readonly github: GitHubDeploymentConfig,
    private readonly audit: (event: Record<string, unknown>) => void,
    private readonly options: GitHubDispatcherOptions = {},
  ) {
    this.tokenManager = new InstallationTokenManager({
      appId: github.app.appId,
      privateKeyPem: github.app.privateKeyPem,
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    });
    this.effectiveConfig = buildEffectiveConfig(github);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
    this.tickMs = options.tickMs ?? 1000;
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.active >= this.maxConcurrent) return;
      // Waiting-for-mirror: finalize exhausted waits, requeue due ones.
      // Schedule spans ~22.5h across attempts 1..5 (ADR-034 A1).
      const waiting = await this.store.listGitHubDeliveries(
        ["waiting-for-mirror"],
        20,
      );
      for (const record of waiting) {
        const updatedMs = Date.parse(record.updatedAt);
        const elapsed = Number.isFinite(updatedMs)
          ? Date.now() - updatedMs
          : Number.POSITIVE_INFINITY;
        const stage = Math.min(Math.max(record.attempts, 1), MAX_ATTEMPTS);
        const required = WAITING_DELAYS_MS[stage - 1] ?? 0;
        if (elapsed < required) continue;
        if (record.attempts >= MAX_ATTEMPTS) {
          await this.store.updateGitHubDelivery(record.deliveryId, {
            state: "completed",
            outcome: {
              kind: "unsupported",
              reason: "mirror-missing-commit",
              conclusion: "neutral",
            },
          });
          this.audit({
            event: "github.delivery.unsupported",
            deliveryId: record.deliveryId,
            reason: "mirror-missing-commit",
          });
          continue;
        }
        await this.store.updateGitHubDelivery(record.deliveryId, {
          state: "queued",
        });
      }
      const queued = await this.store.listGitHubDeliveries(["queued"], 20);
      for (const record of queued) {
        if (this.active >= this.maxConcurrent) break;
        // Retry gate: requeued retryable failures wait out their backoff
        // instead of burning the attempt budget in seconds.
        if (
          record.lastErrorCode !== null &&
          RETRYABLE_CODES.has(record.lastErrorCode) &&
          record.attempts > 0
        ) {
          const updatedMs = Date.parse(record.updatedAt);
          const delay =
            RETRY_DELAYS_MS[
              Math.min(record.attempts - 1, RETRY_DELAYS_MS.length - 1)
            ] ?? 0;
          if (
            Number.isFinite(updatedMs) &&
            Date.now() - updatedMs < delay
          ) {
            continue;
          }
        }
        void this.process(record);
      }
      // Publication sweep: completed deliveries whose publish step has
      // not finished (crash between analysis and publish, or retryable
      // publication failures with backoff).
      const unpublished = await this.store.listUnpublishedGitHubDeliveries(20);
      for (const record of unpublished) {
        if (this.active >= this.maxConcurrent) break;
        if (!this.publishDue(record)) continue;
        void this.publish(record);
      }
    } finally {
      this.ticking = false;
    }
  }

  private publishDue(record: GitHubDeliveryRecord): boolean {
    const attempts = record.publishAttempts ?? 0;
    if (attempts === 0) return true;
    const updatedMs = Date.parse(record.updatedAt);
    if (!Number.isFinite(updatedMs)) return true;
    const delay =
      PUBLISH_DELAYS_MS[Math.min(attempts - 1, PUBLISH_DELAYS_MS.length - 1)] ??
      0;
    return Date.now() - updatedMs >= delay;
  }

  private async publish(record: GitHubDeliveryRecord): Promise<void> {
    if (this.inflight.has(record.deliveryId)) return;
    this.inflight.add(record.deliveryId);
    this.active += 1;
    try {
      // Serialize publication per PR: comment/check list-then-create
      // must never race across deliveries for the same PR (review F2).
      await this.upsertMutex.run(
        `${record.repositoryId}:${record.pullNumber}`,
        () => this.publishLocked(record),
      );
    } finally {
      this.inflight.delete(record.deliveryId);
      this.active -= 1;
    }
  }

  private async publishLocked(
    record: GitHubDeliveryRecord,
    fence?: LeaseFence,
  ): Promise<void> {
    try {
      const client = new GitHubRestClient({
        tokenProvider: () =>
          this.tokenManager.getToken(
            record.installationId ?? 0,
            record.repositoryId,
          ),
        onUnauthorized: () =>
          this.tokenManager.invalidate(
            record.installationId ?? 0,
            record.repositoryId,
          ),
        ...(this.options.fetchFn !== undefined
          ? { fetchFn: this.options.fetchFn }
          : {}),
      });
      const tokenFor = async (): Promise<string> =>
        this.tokenManager.getToken(
          record.installationId ?? 0,
          record.repositoryId,
        );
      const publishResult = await publishDelivery(
        {
          deliveryId: record.deliveryId,
          installationId: record.installationId,
          repositoryId: record.repositoryId,
          pullNumber: record.pullNumber,
          headSha: record.headSha,
          baseSha: record.baseSha,
          state: record.state,
          runId: record.runId,
          semanticKey: record.semanticKey,
          checkRunId: record.checkRunId ?? null,
          commentId: record.commentId ?? null,
          publishedAt: record.publishedAt ?? null,
          annotationsSent: record.annotationsSent ?? null,
          effectiveConfig: record.effectiveConfig ?? null,
          outcome: record.outcome ?? null,
        },
        {
          getToken: tokenFor,
          getPullRequestHead: async (_token, repositoryId, pullNumber) =>
            client.getPullRequestHead(repositoryId, pullNumber),
          listIssueComments: async (_token, repositoryId, pullNumber) =>
            client.listIssueComments(repositoryId, pullNumber),
          getIssueComment: async (_token, repositoryId, commentId) =>
            client.getIssueComment(repositoryId, commentId),
          createIssueComment: async (_token, repositoryId, pullNumber, body) =>
            client.createIssueComment(repositoryId, pullNumber, body),
          updateIssueComment: async (_token, repositoryId, commentId, body) =>
            client.updateIssueComment(repositoryId, commentId, body),
          listCheckRuns: async (_token, repositoryId, headSha, checkName) =>
            client.listCheckRuns(repositoryId, headSha, checkName),
          createCheckRun: async (_token, repositoryId, input) =>
            client.createCheckRun(repositoryId, input),
          updateCheckRun: async (_token, repositoryId, checkId, input) =>
            client.updateCheckRun(repositoryId, checkId, input),
          loadReports: async (runId) => {
            try {
              const [impactText, changeText] = await Promise.all([
                this.store.loadReportText(runId, "impact"),
                this.store.loadReportText(runId, "change"),
              ]);
              if (impactText === null || changeText === null) return null;
              const impact = parseImpactReport(
                JSON.parse(impactText) as unknown,
              );
              if (impact.schemaVersion !== "1.1") return null;
              return {
                impact,
                change: parseChangeReport(JSON.parse(changeText) as unknown),
              };
            } catch {
              return null;
            }
          },
          updateDelivery: async (deliveryId, patch) => {
            await this.store.updateGitHubDelivery(deliveryId, patch, fence);
          },
        },
        {
          failOn: this.effectiveConfig.failOn,
          prCommentMaxFindings: this.effectiveConfig.prCommentMaxFindings,
          ...(this.github.publicBaseUrl !== undefined
            ? { publicBaseUrl: this.github.publicBaseUrl }
            : {}),
        },
      );
      this.audit({
        event: "github.delivery.publish",
        deliveryId: record.deliveryId,
        outcome: publishResult.kind,
      });
    } catch (error) {
      // Bounded-retry taxonomy: transient/network/rate-limit errors and
      // recoverable 404/403/auth states retry with backoff; only
      // config/token-shape failures give up immediately.
      const code0 =
        error instanceof Error && "code" in error
          ? String((error as { code?: unknown }).code ?? "unknown")
          : "unknown";
      const immediateGiveUp =
        code0 === "github_token_invalid" ||
        code0 === "github_config_invalid" ||
        code0 === "github_installation_suspended";
      const attempts = immediateGiveUp
        ? MAX_PUBLISH_ATTEMPTS
        : (record.publishAttempts ?? 0) + 1;
      const code =
        error instanceof Error && "code" in error
          ? String((error as { code?: unknown }).code ?? "unknown")
          : "unknown";
      this.audit({
        event: "github.publish_failed",
        deliveryId: record.deliveryId,
        workspaceId: record.workspaceId,
        code,
        attempts,
        final: attempts >= MAX_PUBLISH_ATTEMPTS,
      });
      if (attempts >= MAX_PUBLISH_ATTEMPTS) {
        // Terminal give-up: record stays completed with the failure
        // visible in lastErrorCode; publishedAt stops the sweep.
        await this.store
          .updateGitHubDelivery(
            record.deliveryId,
            {
              publishAttempts: attempts,
              lastErrorCode: `publish-exhausted:${code}`,
              publishedAt: new Date().toISOString(),
            },
            fence,
          )
          .catch(() => undefined);
      } else {
        await this.store
          .updateGitHubDelivery(
            record.deliveryId,
            {
              publishAttempts: attempts,
              lastErrorCode: `publish:${code}`,
            },
            fence,
          )
          .catch(() => undefined);
      }
    }
  }

  private async process(record: GitHubDeliveryRecord): Promise<void> {
    if (this.inflight.has(record.deliveryId)) return;
    this.inflight.add(record.deliveryId);
    this.active += 1;
    try {
      let claimed: GitHubDeliveryRecord | null;
      try {
        claimed = await this.store.updateGitHubDelivery(record.deliveryId, {
          state: "processing",
          attempts: record.attempts + 1,
        });
      } catch (error) {
        // Lost claim race (another tick/process claimed it first): the
        // winner owns the delivery — never poison it from here.
        if (
          error instanceof Error &&
          (error as { code?: unknown }).code === "STORE_CONFLICT"
        ) {
          return;
        }
        throw error;
      }
      if (claimed === null) return;
      const ports = this.portsFor(claimed);
      const outcome: ProcessOutcome = await processDelivery(
        toView(claimed),
        this.effectiveConfig,
        ports,
      );
      if (
        outcome.kind === "failed" &&
        RETRYABLE_CODES.has(outcome.errorCode) &&
        claimed.attempts < MAX_ATTEMPTS
      ) {
        await this.store.updateGitHubDelivery(record.deliveryId, {
          state: "queued",
          outcome: null,
        });
      }
      this.audit({
        event: "github.delivery.processed",
        deliveryId: record.deliveryId,
        outcome: outcome.kind,
      });
      if (
        outcome.kind === "analyzed" ||
        outcome.kind === "unsupported" ||
        outcome.kind === "failed"
      ) {
        const fresh = await this.store.getGitHubDelivery(
          record.deliveryId,
          record.workspaceId,
        );
        if (fresh !== null) {
          // Release the claim slot first: publish() re-acquires it.
          this.inflight.delete(record.deliveryId);
          await this.publish(fresh);
        }
      }
    } catch (error) {
      this.audit({
        event: "github.dispatcher_error",
        deliveryId: record.deliveryId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      // Only mark failed when this process still owns the claim.
      const current = await this.store
        .getGitHubDelivery(record.deliveryId, record.workspaceId)
        .catch(() => null);
      if (current?.state === "processing") {
        await this.store
          .updateGitHubDelivery(record.deliveryId, {
            state: "failed",
            lastErrorCode: "dispatcher-error",
          })
          .catch(() => undefined);
      }
    } finally {
      this.inflight.delete(record.deliveryId);
      this.active -= 1;
    }
  }

  /**
   * Worker delivery entry (ADR-035 A2): DB-CAS claim with lease +
   * heartbeat, then the same orchestrator/ports as the tick path.
   * Returns false when the claim was lost (another worker owns it
   * or the delivery is ineligible). Publication exclusivity is the
   * DB PublicationClaim (publishById), not the in-process mutex.
   */
  async processDeliveryById(
    deliveryId: string,
    claimedBy: string,
  ): Promise<boolean> {
    const record = await this.store.getGitHubDelivery(deliveryId);
    if (record === null) return false;
    // Due-state gate (M2 review): only freshly queued, due deliveries
    // are claimed here; waiting-for-mirror transitions are the
    // scanner's job, and nextRetryAt backs off duplicate jobs.
    if (record.state !== "queued") return false;
    if (
      record.nextRetryAt !== undefined &&
      record.nextRetryAt !== null &&
      Date.parse(record.nextRetryAt) > Date.now()
    ) {
      return false;
    }
    const claimed = await this.store.claimDelivery(
      deliveryId,
      claimedBy,
      new Date(Date.now() + 60_000).toISOString(),
    );
    if (claimed === null) return false;
    const fence: LeaseFence = {
      claimedBy,
      fenceToken: claimed.fenceToken ?? 0,
    };
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      void this.store
        .heartbeatDelivery(
          deliveryId,
          claimedBy,
          claimed.fenceToken ?? 0,
          new Date(Date.now() + 60_000).toISOString(),
        )
        .then((ok) => {
          if (!ok) leaseLost = true;
        })
        .catch(() => {
          leaseLost = true;
        });
    }, 10_000);
    heartbeat.unref?.();
    try {
      const outcome: ProcessOutcome = await processDelivery(
        toView(claimed),
        this.effectiveConfig,
        this.portsFor(claimed, fence),
      );
      this.audit({
        event: "github.delivery.processed",
        deliveryId,
        outcome: outcome.kind,
      });
      if (leaseLost) {
        // Stale-fence writes must not clobber the new owner (M3):
        // skip the retry requeue and the publication entirely.
        this.audit({
          event: "github.delivery.lease_lost",
          deliveryId,
          claimedBy,
        });
        return true;
      }
      if (
        outcome.kind === "failed" &&
        RETRYABLE_CODES.has(outcome.errorCode) &&
        claimed.attempts < MAX_ATTEMPTS
      ) {
        const delay =
          RETRY_DELAYS_MS[
            Math.min(claimed.attempts - 1, RETRY_DELAYS_MS.length - 1)
          ] ?? 0;
        await this.store.updateGitHubDelivery(
          deliveryId,
          {
            state: "queued",
            outcome: null,
            nextRetryAt: new Date(Date.now() + delay).toISOString(),
          },
          fence,
        );
      }
      if (
        outcome.kind === "analyzed" ||
        outcome.kind === "unsupported" ||
        outcome.kind === "failed"
      ) {
        const fresh = await this.store.getGitHubDelivery(
          deliveryId,
          claimed.workspaceId,
        );
        if (fresh !== null) {
          await this.publishById(fresh, claimedBy, fence);
        }
      }
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        (error as { code?: unknown }).code === "STORE_CONFLICT"
      ) {
        // Fenced write lost the lease: the new owner is in charge.
        this.audit({
          event: "github.delivery.lease_lost",
          deliveryId,
          claimedBy,
        });
        return true;
      }
      this.audit({
        event: "github.dispatcher_error",
        deliveryId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      const current = await this.store
        .getGitHubDelivery(deliveryId, claimed.workspaceId)
        .catch(() => null);
      if (
        current?.state === "processing" &&
        current.fenceToken === claimed.fenceToken
      ) {
        await this.store
          .updateGitHubDelivery(
            deliveryId,
            {
              state: "failed",
              lastErrorCode: "dispatcher-error",
            },
            fence,
          )
          .catch(() => undefined);
      }
      return true;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * Publication with cross-process exclusivity (ADR-035 A2): the
   * PostgreSQL PublicationClaim fence serializes list-then-create
   * per PR across workers; losing the claim defers to the scanner.
   * File mode falls back to the in-process mutex.
   */
  async publishById(
    record: GitHubDeliveryRecord,
    claimedBy: string,
    leaseFence?: LeaseFence,
  ): Promise<boolean> {
    const pgStore = this.store as PostgresServerStore;
    if (typeof pgStore.claimPublication !== "function") {
      await this.upsertMutex.run(
        `${record.repositoryId}:${record.pullNumber}`,
        () => this.publishLocked(record, leaseFence),
      );
      return true;
    }
    // Per-invocation owner (H1 review): a per-process owner would let
    // two concurrent publishes in this process both acquire (the
    // same-owner live lease falls through to a fence increment).
    const owner = `publish-${claimedBy}-${randomUUID()}`;
    const fence = await pgStore.claimPublication({
      workspaceId: record.workspaceId,
      repositoryId: record.repositoryId,
      pullNumber: record.pullNumber,
      claimedBy: owner,
      leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    if (fence === null) return false;
    const renew = setInterval(() => {
      void pgStore
        .renewPublicationClaim({
          workspaceId: record.workspaceId,
          repositoryId: record.repositoryId,
          pullNumber: record.pullNumber,
          claimedBy: owner,
          fenceToken: fence,
          leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        })
        .catch(() => undefined);
    }, 30_000);
    renew.unref?.();
    try {
      await this.publishLocked(record, leaseFence);
      return true;
    } finally {
      clearInterval(renew);
      await pgStore
        .releasePublication({
          workspaceId: record.workspaceId,
          repositoryId: record.repositoryId,
          pullNumber: record.pullNumber,
          claimedBy: owner,
          fenceToken: fence,
        })
        .catch(() => undefined);
    }
  }

  /**
   * Worker scanner (ADR-035 A2/A16): DB-truth backstop run on a
   * repeatable 60s job — finalizes/requeues due waiting-for-mirror
   * deliveries, enqueues due queued retries, and enqueues due
   * publications. Duplicate enqueues are harmless (claim CAS).
   */
  async scanOnce(handlers: {
    enqueueDelivery: (deliveryId: string) => Promise<void>;
    enqueuePublish: (deliveryId: string) => Promise<void>;
  }): Promise<void> {
    const waiting = await this.store.listGitHubDeliveries(
      ["waiting-for-mirror"],
      20,
    );
    for (const record of waiting) {
      const updatedMs = Date.parse(record.updatedAt);
      const elapsed = Number.isFinite(updatedMs)
        ? Date.now() - updatedMs
        : Number.POSITIVE_INFINITY;
      const stage = Math.min(Math.max(record.attempts, 1), MAX_ATTEMPTS);
      const required = WAITING_DELAYS_MS[stage - 1] ?? 0;
      if (elapsed < required) continue;
      if (record.attempts >= MAX_ATTEMPTS) {
        await this.store.updateGitHubDelivery(record.deliveryId, {
          state: "completed",
          outcome: {
            kind: "unsupported",
            reason: "mirror-missing-commit",
            conclusion: "neutral",
          },
        });
        this.audit({
          event: "github.delivery.unsupported",
          deliveryId: record.deliveryId,
          reason: "mirror-missing-commit",
        });
        continue;
      }
      await this.store.updateGitHubDelivery(record.deliveryId, {
        state: "queued",
        nextRetryAt: null,
      });
      await handlers.enqueueDelivery(record.deliveryId);
    }
    const queued = await this.store.listGitHubDeliveries(["queued"], 50);
    for (const record of queued) {
      if (
        record.lastErrorCode !== null &&
        RETRYABLE_CODES.has(record.lastErrorCode) &&
        record.attempts > 0
      ) {
        if (
          record.nextRetryAt !== undefined &&
          record.nextRetryAt !== null
        ) {
          if (Date.parse(record.nextRetryAt) > Date.now()) continue;
        } else {
          const updatedMs = Date.parse(record.updatedAt);
          const delay =
            RETRY_DELAYS_MS[
              Math.min(record.attempts - 1, RETRY_DELAYS_MS.length - 1)
            ] ?? 0;
          if (
            Number.isFinite(updatedMs) &&
            Date.now() - updatedMs < delay
          ) {
            continue;
          }
        }
      }
      await handlers.enqueueDelivery(record.deliveryId);
    }
    const unpublished =
      await this.store.listUnpublishedGitHubDeliveries(20);
    for (const record of unpublished) {
      if (!this.publishDue(record)) continue;
      await handlers.enqueuePublish(record.deliveryId);
    }
  }

  private portsFor(
    record: GitHubDeliveryRecord,
    fence?: LeaseFence,
  ): GitHubWorkPorts {
    const store = this.store;
    const clientFor = (): GitHubRestClient => {
      const installationId = record.installationId ?? 0;
      return new GitHubRestClient({
        tokenProvider: () =>
          this.tokenManager.getToken(installationId, record.repositoryId),
        onUnauthorized: () =>
          this.tokenManager.invalidate(installationId, record.repositoryId),
        ...(this.options.fetchFn !== undefined
          ? { fetchFn: this.options.fetchFn }
          : {}),
      });
    };
    return {
      resolveMirror: async (workspaceId, githubRepositoryId) => {
        const binding = await store.getGitHubBinding(
          workspaceId,
          githubRepositoryId,
        );
        if (binding === null) return null;
        const repositories = await store.listRepositories(workspaceId);
        const repo = repositories.find((r) => r.id === binding.apiRepositoryId);
        if (repo === undefined) return null;
        return {
          apiRepositoryId: repo.id,
          gitRepositoryId: repo.gitRepositoryId,
          canonicalPath: repo.canonicalPath,
        };
      },
      getToken: (installationId, repositoryId) =>
        this.tokenManager.getToken(installationId, repositoryId),
      getPullRequestHead: async (_token, repositoryId, pullNumber) =>
        clientFor().getPullRequestHead(repositoryId, pullNumber),
      upsertInProgressCheck: async ({ repositoryId, headSha, externalId }) =>
        // Serialize list-then-create per logical check so concurrent
        // same-head deliveries cannot both create (P7-4 reuses this).
        this.upsertMutex.run(`${repositoryId}:${externalId}`, async () => {
          const client = clientFor();
          const existing = await client.listCheckRuns(
            repositoryId,
            headSha,
            "ChangeImpact",
          );
          const found = existing.find((c) => c.externalId === externalId);
          if (found !== undefined) {
            await client.updateCheckRun(repositoryId, found.id, {
              status: "in_progress",
              outputTitle: "ChangeImpact analysis in progress",
              outputSummary: "Analyzing pull request changes.",
            });
            return { checkId: found.id };
          }
          const created = await client.createCheckRun(repositoryId, {
            name: "ChangeImpact",
            headSha,
            externalId,
            status: "in_progress",
            outputTitle: "ChangeImpact analysis in progress",
            outputSummary: "Analyzing pull request changes.",
          });
          return { checkId: created.id };
        }),
      runAnalysis: async ({ workspaceId, mirror, baseSha, headSha, semanticKey, scanConfig }) => {
        // Pre-flight OID presence in the mirror (ADR-034 A1): the engine
        // surfaces missing refs as generic E_GIT, so verify explicitly
        // with typed codes before creating any run.
        try {
          const repo = await GitRepository.open(mirror.canonicalPath);
          const resolvedBase = await repo.resolveCommit(
            baseSha,
            "E_BASE_NOT_FOUND",
          );
          const resolvedHead = await repo.resolveCommit(
            headSha,
            "E_HEAD_NOT_FOUND",
          );
          if (
            resolvedBase.toLowerCase() !== baseSha.toLowerCase() ||
            resolvedHead.toLowerCase() !== headSha.toLowerCase()
          ) {
            return {
              kind: "failed",
              errorCode: "E_GIT",
            } satisfies AnalysisRunOutcome;
          }
        } catch (error) {
          if (
            isChangeImpactError(error) &&
            MISSING_COMMIT_CODES.has(error.code)
          ) {
            return { kind: "missing-commit" } satisfies AnalysisRunOutcome;
          }
          throw error;
        }
        const run = await this.analysisService.submit({
          workspaceId,
          apiRepositoryId: mirror.apiRepositoryId,
          gitRepositoryId: mirror.gitRepositoryId,
          base: baseSha,
          head: headSha,
          comparison: "merge-base",
          requestHash: semanticKey,
          idempotencyKeyHash: semanticKey,
          canonicalPath: mirror.canonicalPath,
          scanConfig,
          retryInterrupted: true,
        });
        if (run.status === "failed" || run.status === "cancelled") {
          const code = run.errorCode ?? "E_ANALYSIS";
          if (MISSING_COMMIT_CODES.has(code)) {
            return { kind: "missing-commit", runId: run.id } satisfies AnalysisRunOutcome;
          }
          if (code === "E_GIT") {
            // TOCTOU: mirror changed between preflight and engine run.
            // Re-probe to distinguish missing-now from corrupt.
            try {
              const repo = await GitRepository.open(mirror.canonicalPath);
              await repo.resolveCommit(baseSha, "E_BASE_NOT_FOUND");
              await repo.resolveCommit(headSha, "E_HEAD_NOT_FOUND");
            } catch (probeError) {
              if (
                isChangeImpactError(probeError) &&
                MISSING_COMMIT_CODES.has(probeError.code)
              ) {
                return {
                  kind: "missing-commit",
                  runId: run.id,
                } satisfies AnalysisRunOutcome;
              }
            }
          }
          return {
            kind: "failed",
            runId: run.id,
            errorCode: code,
          } satisfies AnalysisRunOutcome;
        }
        if (run.status !== "completed") {
          return {
            kind: "failed",
            runId: run.id,
            errorCode: "E_ANALYSIS",
          } satisfies AnalysisRunOutcome;
        }
        const text = await store.loadReportText(run.id, "impact");
        if (text === null) {
          return {
            kind: "failed",
            runId: run.id,
            errorCode: "E_ANALYSIS",
          } satisfies AnalysisRunOutcome;
        }
        let report: ReturnType<typeof parseImpactReport>;
        try {
          report = parseImpactReport(JSON.parse(text) as unknown);
        } catch {
          return {
            kind: "failed",
            runId: run.id,
            errorCode: "E_ANALYSIS",
          } satisfies AnalysisRunOutcome;
        }
        if (report.schemaVersion !== "1.1") {
          return {
            kind: "failed",
            runId: run.id,
            errorCode: "E_ANALYSIS",
          } satisfies AnalysisRunOutcome;
        }
        return {
          kind: "completed",
          runId: run.id,
          report: {
            scan: { partial: report.scan.partial },
            findings: report.findings,
            riskAssessments: report.riskAssessments,
          },
        } satisfies AnalysisRunOutcome;
      },
      updateDelivery: async (deliveryId, patch) => {
        await store.updateGitHubDelivery(deliveryId, patch, fence);
      },
    };
  }
}
