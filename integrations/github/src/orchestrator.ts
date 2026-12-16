import { GitHubIntegrationError } from "./errors.js";
import {
  coercePersistedEffectiveConfig,
  computeConfigDigest,
  computeSemanticKey,
  type EffectiveGitHubConfig,
} from "./semantic.js";

/**
 * PR analysis orchestration behind injected ports (ADR-034 R-H/R-L/A1–A7).
 * The package owns semantics; `apps/api` wires concrete adapters
 * (server-store inbox, token manager, REST client, AnalysisService).
 * Publication (comment/check completion) is P7-4 and consumes the
 * persisted outcome written here.
 */

export interface DeliveryView {
  deliveryId: string;
  workspaceId: string;
  installationId: number | null;
  repositoryId: number;
  pullNumber: number;
  action: string;
  draft: boolean;
  baseSha: string;
  headSha: string;
  state: string;
  attempts: number;
  /** Persisted operator config from acceptance, when present (A2/A7). */
  effectiveConfig?: unknown;
}

export interface MirrorResolution {
  apiRepositoryId: string;
  gitRepositoryId: string;
  canonicalPath: string;
}

export interface AnalysisGateReport {
  scan: { partial: boolean };
  findings: Array<{ id: string }>;
  riskAssessments: Array<{ findingId: string; band: string }>;
}

export type AnalysisRunOutcome =
  | { kind: "completed"; runId: string; report: AnalysisGateReport }
  | { kind: "missing-commit"; runId?: string | undefined }
  | { kind: "failed"; runId?: string | undefined; errorCode: string };

export interface DeliveryPatch {
  state?:
    | "queued"
    | "processing"
    | "waiting-for-mirror"
    | "held"
    | "completed"
    | "failed"
    | "superseded"
    | undefined;
  semanticKey?: string | null | undefined;
  effectiveConfig?: EffectiveGitHubConfig | null | undefined;
  outcome?:
    | {
        kind: "completed" | "unsupported" | "failed";
        reason: string | null;
        conclusion: "success" | "failure" | "neutral" | null;
      }
    | null
    | undefined;
  checkRunId?: number | null | undefined;
  runId?: string | null | undefined;
  lastErrorCode?: string | null | undefined;
  headSha?: string | undefined;
  baseSha?: string | undefined;
  draft?: boolean | undefined;
}

export interface GitHubWorkPorts {
  resolveMirror(
    workspaceId: string,
    githubRepositoryId: number,
  ): Promise<MirrorResolution | null>;
  getToken(installationId: number, repositoryId: number): Promise<string>;
  getPullRequestHead(
    token: string,
    repositoryId: number,
    pullNumber: number,
  ): Promise<{ headSha: string; baseSha?: string | undefined }>;
  upsertInProgressCheck(input: {
    token: string;
    repositoryId: number;
    headSha: string;
    externalId: string;
  }): Promise<{ checkId: number }>;
  runAnalysis(input: {
    workspaceId: string;
    mirror: MirrorResolution;
    baseSha: string;
    headSha: string;
    semanticKey: string;
    configDigest: string;
    /** Effective (possibly persisted) scan config to execute with. */
    scanConfig: EffectiveGitHubConfig["scanConfig"];
  }): Promise<AnalysisRunOutcome>;
  updateDelivery(deliveryId: string, patch: DeliveryPatch): Promise<void>;
}

export type ProcessOutcome =
  | { kind: "held" }
  | { kind: "waiting" }
  | { kind: "unsupported"; reason: string }
  | { kind: "superseded" }
  | { kind: "analyzed"; runId: string; conclusion: "success" | "failure" | "neutral" }
  | { kind: "failed"; errorCode: string };

const BAND_RANK: Readonly<Record<string, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function errorCodeOf(error: unknown): string {
  if (error instanceof GitHubIntegrationError) return error.code;
  // Preserve typed engine/store codes (E_GIT, E_BASE_NOT_FOUND, …)
  // structurally — the package does not depend on their classes.
  if (
    error !== null &&
    typeof error === "object" &&
    typeof (error as { code?: unknown }).code === "string" &&
    /^[A-Z][A-Z0-9_]+$/u.test((error as { code: string }).code)
  ) {
    return (error as { code: string }).code;
  }
  return "github_api_error";
}

export async function processDelivery(
  record: DeliveryView,
  effectiveConfig: EffectiveGitHubConfig,
  ports: GitHubWorkPorts,
): Promise<ProcessOutcome> {
  // Held drafts never reach the orchestrator: acceptance parks them
  // (A6), newer deliveries supersede them, and ready_for_review arrives
  // as its own queued record. A held record passed here defensively
  // returns held without touching GitHub.
  if (record.state === "held") {
    return { kind: "held" };
  }

  const fail = async (
    errorCode: string,
    runId?: string,
  ): Promise<ProcessOutcome> => {
    // Store-full/config-conflict are operator-capacity outcomes, not
    // analysis failures: neutral check with an explicit reason (A5/A12).
    const terminalNeutral = new Set([
      "STORE_TOO_LARGE",
      "STORE_CONFLICT",
      "config-conflict",
      "store-full",
    ]);
    const conclusion = terminalNeutral.has(errorCode) ? "neutral" : "failure";
    await ports.updateDelivery(record.deliveryId, {
      state: "failed",
      ...(runId !== undefined ? { runId } : {}),
      lastErrorCode: errorCode,
      outcome: { kind: "failed", reason: errorCode, conclusion },
    });
    return { kind: "failed", errorCode };
  };

  const mirror = await ports.resolveMirror(
    record.workspaceId,
    record.repositoryId,
  );
  if (mirror === null) {
    await ports.updateDelivery(record.deliveryId, {
      state: "completed",
      outcome: { kind: "unsupported", reason: "no-binding", conclusion: "neutral" },
    });
    return { kind: "unsupported", reason: "no-binding" };
  }
  if (record.installationId === null) {
    await ports.updateDelivery(record.deliveryId, {
      state: "completed",
      outcome: {
        kind: "unsupported",
        reason: "missing-installation",
        conclusion: "neutral",
      },
    });
    return { kind: "unsupported", reason: "missing-installation" };
  }

  // A2/A7: a config persisted at acceptance wins over the dispatcher's
  // current config, so retries after restart/env changes reuse the
  // original gate decision and semantic identity.
  const persisted = coercePersistedEffectiveConfig(record.effectiveConfig);
  const effective = persisted ?? effectiveConfig;
  const configDigest = computeConfigDigest(effective);
  const semanticKey = computeSemanticKey({
    installationId: record.installationId,
    repositoryId: record.repositoryId,
    pullNumber: record.pullNumber,
    headSha: record.headSha,
    baseSha: record.baseSha,
    configDigest,
  });
  await ports.updateDelivery(record.deliveryId, {
    semanticKey,
    effectiveConfig: effective,
    draft: false,
  });

  let token: string;
  try {
    token = await ports.getToken(record.installationId, record.repositoryId);
  } catch (error) {
    return fail(errorCodeOf(error));
  }

  let prHead: string;
  let prBase: string | undefined;
  try {
    const pr = await ports.getPullRequestHead(
      token,
      record.repositoryId,
      record.pullNumber,
    );
    prHead = pr.headSha;
    prBase = pr.baseSha;
  } catch (error) {
    return fail(errorCodeOf(error));
  }
  if (
    prHead !== record.headSha ||
    (prBase !== undefined && prBase !== record.baseSha)
  ) {
    await ports.updateDelivery(record.deliveryId, { state: "superseded" });
    return { kind: "superseded" };
  }

  let checkId: number;
  try {
    const check = await ports.upsertInProgressCheck({
      token,
      repositoryId: record.repositoryId,
      headSha: record.headSha,
      externalId: semanticKey,
    });
    checkId = check.checkId;
  } catch (error) {
    return fail(errorCodeOf(error));
  }
  await ports.updateDelivery(record.deliveryId, { checkRunId: checkId });

  let analysis: AnalysisRunOutcome;
  try {
    analysis = await ports.runAnalysis({
      workspaceId: record.workspaceId,
      mirror,
      baseSha: record.baseSha,
      headSha: record.headSha,
      semanticKey,
      configDigest,
      scanConfig: effective.scanConfig,
    });
  } catch (error) {
    return fail(errorCodeOf(error));
  }

  if (analysis.kind === "missing-commit") {
    await ports.updateDelivery(record.deliveryId, {
      state: "waiting-for-mirror",
      ...(analysis.runId !== undefined ? { runId: analysis.runId } : {}),
      lastErrorCode: "mirror-missing-commit",
    });
    return { kind: "waiting" };
  }
  if (analysis.kind === "failed") {
    return fail(analysis.errorCode, analysis.runId);
  }

  // Pre-publish head/base recheck: moved refs supersede this result.
  // (P7-4's publisher must recheck again immediately before publishing:
  // this outcome is not by itself publishable proof of currency.)
  try {
    const recheck = await ports.getPullRequestHead(
      token,
      record.repositoryId,
      record.pullNumber,
    );
    if (
      recheck.headSha !== record.headSha ||
      (recheck.baseSha !== undefined && recheck.baseSha !== record.baseSha)
    ) {
      await ports.updateDelivery(record.deliveryId, {
        state: "superseded",
        runId: analysis.runId,
      });
      return { kind: "superseded" };
    }
  } catch (error) {
    return fail(errorCodeOf(error), analysis.runId);
  }

  const assessed = new Set(
    analysis.report.riskAssessments.map((a) => a.findingId),
  );
  const incomplete =
    analysis.report.scan.partial ||
    analysis.report.findings.some((f) => !assessed.has(f.id));
  const threshold = BAND_RANK[effective.failOn] ?? 2;
  const met = analysis.report.riskAssessments.some(
    (a) => (BAND_RANK[a.band] ?? -1) >= threshold,
  );
  const conclusion: "success" | "failure" | "neutral" = incomplete
    ? "neutral"
    : met
      ? "failure"
      : "success";
  const reason = incomplete
    ? "incomplete-analysis"
    : met
      ? "fail-on-threshold"
      : null;
  await ports.updateDelivery(record.deliveryId, {
    state: "completed",
    runId: analysis.runId,
    outcome: { kind: "completed", reason, conclusion },
  });
  return { kind: "analyzed", runId: analysis.runId, conclusion };
}
