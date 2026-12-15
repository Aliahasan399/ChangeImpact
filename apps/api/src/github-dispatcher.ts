import { resolveScanConfig, type ScanConfigInput } from "@changeimpact/core";
import {
  GitHubRestClient,
  InstallationTokenManager,
  processDelivery,
  GITHUB_POLICY_VERSION,
  type AnalysisRunOutcome,
  type DeliveryView,
  type EffectiveGitHubConfig,
  type GitHubDeploymentConfig,
  type GitHubWorkPorts,
  type ProcessOutcome,
} from "@changeimpact/github";
import { parseImpactReport } from "@changeimpact/report";
import { GitRepository } from "@changeimpact/git-intel";
import { isChangeImpactError } from "@changeimpact/core";
import type {
  FileServerStore,
  GitHubDeliveryRecord,
} from "@changeimpact/server-store";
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
]);
const MISSING_COMMIT_CODES = new Set([
  "E_BASE_NOT_FOUND",
  "E_HEAD_NOT_FOUND",
  "E_GIT_NOT_FOUND",
  "E_REPO_NOT_FOUND",
  "E_REPO_INVALID",
]);

export interface GitHubDispatcherOptions {
  fetchFn?: typeof fetch;
  maxConcurrent?: number;
  tickMs?: number;
}

function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** attempts, 300_000);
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
  };
}

export class GitHubDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private active = 0;
  private readonly tokenManager: InstallationTokenManager;
  private readonly effectiveConfig: EffectiveGitHubConfig;
  private readonly maxConcurrent: number;
  private readonly tickMs: number;

  constructor(
    private readonly store: FileServerStore,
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
    this.effectiveConfig = {
      failOn: github.failOn,
      prCommentMaxFindings: github.prCommentMaxFindings,
      scanConfig: resolveScanConfig({}) as unknown as Record<string, unknown>,
      policyVersion: GITHUB_POLICY_VERSION,
    };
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
    if (this.active >= this.maxConcurrent) return;
    // Waiting-for-mirror: finalize exhausted waits, requeue due ones.
    const waiting = await this.store.listGitHubDeliveries(
      ["waiting-for-mirror"],
      20,
    );
    for (const record of waiting) {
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
      const updatedMs = Date.parse(record.updatedAt);
      if (
        Number.isFinite(updatedMs) &&
        Date.now() - updatedMs >= backoffMs(record.attempts)
      ) {
        await this.store.updateGitHubDelivery(record.deliveryId, {
          state: "queued",
        });
      }
    }
    const queued = await this.store.listGitHubDeliveries(["queued"], 20);
    for (const record of queued) {
      if (this.active >= this.maxConcurrent) break;
      void this.process(record);
    }
  }

  private async process(record: GitHubDeliveryRecord): Promise<void> {
    this.active += 1;
    try {
      const claimed = await this.store.updateGitHubDelivery(record.deliveryId, {
        state: "processing",
        attempts: record.attempts + 1,
      });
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
        claimed.attempts + 1 < MAX_ATTEMPTS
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
    } catch (error) {
      this.audit({
        event: "github.dispatcher_error",
        deliveryId: record.deliveryId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      await this.store
        .updateGitHubDelivery(record.deliveryId, {
          state: "failed",
          lastErrorCode: "dispatcher-error",
        })
        .catch(() => undefined);
    } finally {
      this.active -= 1;
    }
  }

  private portsFor(record: GitHubDeliveryRecord): GitHubWorkPorts {
    const store = this.store;
    const clientFor = (): GitHubRestClient => {
      const installationId = record.installationId ?? 0;
      return new GitHubRestClient({
        tokenProvider: () =>
          this.tokenManager.getToken(installationId, record.repositoryId),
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
      upsertInProgressCheck: async ({ repositoryId, headSha, externalId }) => {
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
      },
      runAnalysis: async ({ workspaceId, mirror, baseSha, headSha, semanticKey }) => {
        // Pre-flight OID presence in the mirror (ADR-034 A1): the engine
        // surfaces missing refs as generic E_GIT, so verify explicitly
        // with typed codes before creating any run.
        try {
          const repo = await GitRepository.open(mirror.canonicalPath);
          await repo.resolveCommit(baseSha, "E_BASE_NOT_FOUND");
          await repo.resolveCommit(headSha, "E_HEAD_NOT_FOUND");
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
          scanConfig: this.effectiveConfig.scanConfig as ScanConfigInput,
        });
        if (run.status === "failed" || run.status === "cancelled") {
          const code = run.errorCode ?? "E_ANALYSIS";
          if (MISSING_COMMIT_CODES.has(code)) {
            return { kind: "missing-commit", runId: run.id } satisfies AnalysisRunOutcome;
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
        await store.updateGitHubDelivery(deliveryId, patch);
      },
    };
  }
}
