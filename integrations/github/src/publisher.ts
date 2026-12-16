import { createHash } from "node:crypto";
import { GitHubIntegrationError } from "./errors.js";
import {
  annotationBatches,
  buildAnnotations,
  escapeCommentText,
  prCommentMarker,
  renderPrComment,
  MAX_ANNOTATIONS_PER_REQUEST,
  type CheckAnnotation,
} from "./comment.js";
import { coercePersistedEffectiveConfig } from "./semantic.js";
import {
  stableStringify,
  type ChangeReport,
  type ImpactReportV11,
} from "@changeimpact/report";

/**
 * Publication (ADR-034 R-L/R-M): exactly one marker comment + one Check
 * Run completion per analyzed head. Idempotent upserts recover after
 * uncertain API outcomes by re-listing before creating; the delivery
 * record persists comment/check ids as they are confirmed.
 */

export interface PublicationRecordView {
  deliveryId: string;
  installationId: number | null;
  repositoryId: number;
  pullNumber: number;
  headSha: string;
  baseSha: string;
  state: string;
  runId: string | null;
  semanticKey: string | null;
  checkRunId: number | null | undefined;
  commentId: number | null | undefined;
  publishedAt: string | null | undefined;
  annotationsSent: number | null | undefined;
  effectiveConfig: unknown;
  outcome: {
    kind: "completed" | "unsupported" | "failed";
    reason: string | null;
    conclusion: "success" | "failure" | "neutral" | null;
  } | null | undefined;
}

export interface PublicationPorts {
  getToken(installationId: number, repositoryId: number): Promise<string>;
  getPullRequestHead(
    token: string,
    repositoryId: number,
    pullNumber: number,
  ): Promise<{ headSha: string; baseSha?: string | undefined }>;
  listIssueComments(
    token: string,
    repositoryId: number,
    pullNumber: number,
  ): Promise<Array<{ id: number; body: string; authorLogin: string | null }>>;
  getIssueComment(
    token: string,
    repositoryId: number,
    commentId: number,
  ): Promise<{ id: number; body: string; authorLogin: string | null } | null>;
  createIssueComment(
    token: string,
    repositoryId: number,
    pullNumber: number,
    body: string,
  ): Promise<{ id: number }>;
  updateIssueComment(
    token: string,
    repositoryId: number,
    commentId: number,
    body: string,
  ): Promise<void>;
  listCheckRuns(
    token: string,
    repositoryId: number,
    headSha: string,
    checkName: string,
  ): Promise<
    Array<{
      id: number;
      externalId: string | null;
      status?: string | null | undefined;
      annotationsCount?: number | null | undefined;
    }>
  >;
  createCheckRun(
    token: string,
    repositoryId: number,
    input: {
      name: string;
      headSha: string;
      externalId: string;
      status: "in_progress" | "completed";
      conclusion?: "success" | "failure" | "neutral" | "cancelled" | undefined;
      outputTitle?: string | undefined;
      outputSummary?: string | undefined;
      annotations?: CheckAnnotation[] | undefined;
    },
  ): Promise<{ id: number }>;
  updateCheckRun(
    token: string,
    repositoryId: number,
    checkId: number,
    input: {
      status: "in_progress" | "completed";
      conclusion?: "success" | "failure" | "neutral" | "cancelled" | undefined;
      outputTitle?: string | undefined;
      outputSummary?: string | undefined;
      annotations?: CheckAnnotation[] | undefined;
    },
  ): Promise<void>;
  loadReports(
    runId: string,
  ): Promise<{ impact: ImpactReportV11; change: ChangeReport } | null>;
  updateDelivery(
    deliveryId: string,
    patch: {
      state?: "completed" | "superseded" | undefined;
      checkRunId?: number | null | undefined;
      commentId?: number | null | undefined;
      publishedAt?: string | null | undefined;
      annotationsSent?: number | undefined;
    },
  ): Promise<void>;
}

export interface PublishOptions {
  failOn: string;
  prCommentMaxFindings: number;
  publicBaseUrl?: string | undefined;
  nowIso?: () => string;
}

export type PublishOutcome =
  | { kind: "published" }
  | { kind: "already-published" }
  | { kind: "superseded" }
  | { kind: "pending" };

const CHECK_NAME = "ChangeImpact";

export async function publishDelivery(
  record: PublicationRecordView,
  ports: PublicationPorts,
  options: PublishOptions,
): Promise<PublishOutcome> {
  if (record.publishedAt !== null && record.publishedAt !== undefined) {
    return { kind: "already-published" };
  }
  if (record.outcome === null || record.outcome === undefined) {
    return { kind: "pending" };
  }
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  // Rendering follows the persisted-at-acceptance gate decision (A2),
  // not whatever the dispatcher happens to be configured with now.
  const persisted = coercePersistedEffectiveConfig(record.effectiveConfig);
  const effectiveOptions = {
    failOn: persisted?.failOn ?? options.failOn,
    prCommentMaxFindings:
      persisted?.prCommentMaxFindings ?? options.prCommentMaxFindings,
  };
  if (record.installationId === null) {
    // Nothing can be published without an installation; record the
    // terminal state so the sweep stops instead of retrying forever.
    await ports.updateDelivery(record.deliveryId, { publishedAt: nowIso() });
    return { kind: "published" };
  }
  const token = await ports.getToken(
    record.installationId,
    record.repositoryId,
  );

  // Immediate pre-publish recheck (P7-3 outcome alone is never proof
  // of currency): a moved head/base supersedes this delivery.
  const current = await ports.getPullRequestHead(
    token,
    record.repositoryId,
    record.pullNumber,
  );
  if (
    current.headSha !== record.headSha ||
    (current.baseSha !== undefined && current.baseSha !== record.baseSha)
  ) {
    await ports.updateDelivery(record.deliveryId, { state: "superseded" });
    return { kind: "superseded" };
  }

  // Deterministic fallback identity for deliveries that never reached
  // semantic-key computation (e.g. no-binding): same PR/head/config
  // converges on one check instead of one per delivery.
  const externalId =
    record.semanticKey ??
    createHash("sha256")
      .update(
        stableStringify([
          record.repositoryId,
          record.pullNumber,
          record.headSha,
          record.baseSha,
          record.effectiveConfig ?? null,
        ]),
        "utf8",
      )
      .digest("hex");
  const conclusion =
    record.outcome.conclusion ??
    (record.outcome.kind === "failed" ? "failure" : "neutral");

  let annotations: CheckAnnotation[] = [];
  let unannotatedCount = 0;
  let reports: { impact: ImpactReportV11; change: ChangeReport } | null = null;
  if (record.outcome.kind === "completed" && record.runId !== null) {
    reports = await ports.loadReports(record.runId);
  }

  // Comment first (completed + unsupported kinds), persisted by id.
  if (record.outcome.kind !== "failed") {
    const marker = prCommentMarker(record.repositoryId, record.pullNumber);
    let body: string;
    if (reports !== null) {
      const mapping = buildAnnotations(reports.impact, reports.change);
      annotations = mapping.annotations;
      unannotatedCount = mapping.unannotatedCount;
      body = renderPrComment({
        impact: reports.impact,
        change: reports.change,
        conclusion,
        reason: record.outcome.reason,
        failOn: effectiveOptions.failOn,
        githubRepositoryId: record.repositoryId,
        pullNumber: record.pullNumber,
        maxFindings: effectiveOptions.prCommentMaxFindings,
        ...(options.publicBaseUrl !== undefined
          ? { publicBaseUrl: options.publicBaseUrl }
          : {}),
        ...(record.runId !== null ? { runId: record.runId } : {}),
        unannotatedCount,
      });
    } else {
      body = [
        marker,
        `## ChangeImpact analysis — ${conclusion}`,
        "",
        record.outcome.kind === "unsupported"
          ? `Analysis unsupported: ${escapeCommentText(String(record.outcome.reason ?? "unavailable"))}`
          : "Analysis completed but the stored report could not be loaded.",
      ].join("\n");
    }
    const isBotComment = (c: { authorLogin: string | null }): boolean =>
      c.authorLogin !== null && c.authorLogin.endsWith("[bot]");
    let commentId = record.commentId ?? null;
    if (commentId !== null) {
      const existing = await ports.getIssueComment(
        token,
        record.repositoryId,
        commentId,
      );
      if (
        existing !== null &&
        existing.body.includes(marker) &&
        (existing.authorLogin === null || isBotComment(existing))
      ) {
        try {
          await ports.updateIssueComment(
            token,
            record.repositoryId,
            commentId,
            body,
          );
        } catch (error) {
          // A planted marker quote (or lost ownership/deletion race)
          // must not strand publication: fall through to list search.
          if (
            !(error instanceof GitHubIntegrationError) ||
            (error.code !== "github_forbidden" &&
              error.code !== "github_not_found")
          ) {
            throw error;
          }
          commentId = null;
        }
      } else {
        commentId = null;
      }
    }
    if (commentId === null) {
      const listed = await ports.listIssueComments(
        token,
        record.repositoryId,
        record.pullNumber,
      );
      // Only bot-authored marker comments are upsert targets: a human
      // quoting the marker can never hijack the bot's comment slot.
      const found = listed.find(
        (c) => c.body.includes(marker) && isBotComment(c),
      );
      if (found !== undefined) {
        try {
          await ports.updateIssueComment(
            token,
            record.repositoryId,
            found.id,
            body,
          );
          commentId = found.id;
        } catch (error) {
          // Another bot's marker or a deletion race: fall through to
          // create our own comment rather than stranding publication.
          if (
            !(error instanceof GitHubIntegrationError) ||
            (error.code !== "github_forbidden" &&
              error.code !== "github_not_found")
          ) {
            throw error;
          }
          const created = await ports.createIssueComment(
            token,
            record.repositoryId,
            record.pullNumber,
            body,
          );
          commentId = created.id;
        }
      } else {
        const created = await ports.createIssueComment(
          token,
          record.repositoryId,
          record.pullNumber,
          body,
        );
        commentId = created.id;
      }
      await ports.updateDelivery(record.deliveryId, { commentId });
    }
  }

  // Check completion with annotation batches (≤50 per request).
  const summaryLines = [
    `ChangeImpact ${conclusion}${record.outcome.reason !== null ? `: ${record.outcome.reason}` : ""}`,
    `Head ${record.headSha.slice(0, 12)} · Gate --fail-on ${effectiveOptions.failOn}`,
  ];
  if (reports !== null) {
    summaryLines.push(
      `Findings: ${reports.impact.findings.length} · Support annotations: ${annotations.length}${unannotatedCount > 0 ? ` · ${unannotatedCount} finding(s) without a proven diff-line location (comment only)` : ""}`,
    );
  }
  const summary = summaryLines.join("\n");
  const batches = annotationBatches(annotations);
  // Resume-safe annotation progress: annotationsSent counts annotations
  // already accepted by GitHub; batches are never re-sent (append-only).
  // Batch boundaries are cumulative-ceil: a completed final partial
  // batch (sentCount == total) correctly resumes past the end.
  let sentCount = Math.min(record.annotationsSent ?? 0, annotations.length);
  let startBatch =
    sentCount === 0
      ? 0
      : Math.min(
          batches.length,
          Math.ceil(sentCount / MAX_ANNOTATIONS_PER_REQUEST),
        );
  const nextBatch = (): CheckAnnotation[] => batches[startBatch] ?? [];

  let checkId = record.checkRunId ?? null;
  if (checkId === null || annotations.length > 0) {
    // Ground-truth resume: the check's own annotations_count (when the
    // API reports it) overrides local progress — across crashes and
    // across semantically identical deliveries sharing one check.
    const listed = await ports.listCheckRuns(
      token,
      record.repositoryId,
      record.headSha,
      CHECK_NAME,
    );
    const found =
      listed.find((c) => c.externalId === externalId) ??
      (checkId !== null ? listed.find((c) => c.id === checkId) : undefined);
    if (found !== undefined) {
      checkId ??= found.id;
      const serverCount = found.annotationsCount ?? null;
      if (serverCount !== null && serverCount > sentCount) {
        sentCount = Math.min(serverCount, annotations.length);
        startBatch =
          sentCount === 0
            ? 0
            : Math.min(
                batches.length,
                Math.ceil(sentCount / MAX_ANNOTATIONS_PER_REQUEST),
              );
      }
    }
  }
  if (checkId !== null) {
    const batch = nextBatch();
    try {
      await ports.updateCheckRun(token, record.repositoryId, checkId, {
        status: "completed",
        conclusion,
        outputTitle: `ChangeImpact: ${conclusion}`,
        outputSummary: summary,
        annotations: batch,
      });
    } catch (error) {
      if (
        !(error instanceof GitHubIntegrationError) ||
        error.code !== "github_not_found"
      ) {
        throw error;
      }
      // Persisted check was deleted: fall through to list/create below.
      checkId = null;
    }
    if (checkId !== null) {
      sentCount += batch.length;
      startBatch += 1;
      await ports.updateDelivery(record.deliveryId, {
        annotationsSent: sentCount,
      });
    }
  }
  if (checkId === null) {
    const created = await ports.createCheckRun(token, record.repositoryId, {
      name: CHECK_NAME,
      headSha: record.headSha,
      externalId,
      status: "completed",
      conclusion,
      outputTitle: `ChangeImpact: ${conclusion}`,
      outputSummary: summary,
      annotations: nextBatch(),
    });
    checkId = created.id;
    sentCount += nextBatch().length;
    startBatch += 1;
    await ports.updateDelivery(record.deliveryId, {
      checkRunId: checkId,
      annotationsSent: sentCount,
    });
  }
  for (let index = startBatch; index < batches.length; index += 1) {
    const batch = batches[index] as CheckAnnotation[];
    await ports.updateCheckRun(token, record.repositoryId, checkId, {
      status: "completed",
      conclusion,
      outputTitle: `ChangeImpact: ${conclusion}`,
      outputSummary: summary,
      annotations: batch,
    });
    sentCount += batch.length;
    await ports.updateDelivery(record.deliveryId, {
      annotationsSent: sentCount,
    });
  }

  await ports.updateDelivery(record.deliveryId, { publishedAt: nowIso() });
  return { kind: "published" };
}

export function isRetryablePublishError(error: unknown): boolean {
  return (
    error instanceof GitHubIntegrationError &&
    (error.code === "github_network" ||
      error.code === "github_timeout" ||
      error.code === "github_rate_limited" ||
      error.code === "github_secondary_rate_limited" ||
      error.code === "github_api_error")
  );
}
