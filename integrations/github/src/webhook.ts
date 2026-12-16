import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Webhook verification + payload normalization (ADR-034 R-I/R-O).
 * Verification is HMAC-SHA256 over the exact raw body bytes, compared in
 * constant time. GitHub provides no signed timestamp; replay protection
 * is delivery dedupe + semantic PR/head idempotency (in the API layer).
 */
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/iu;
const HEX40_RE = /^[0-9a-f]{40}$/iu;
const DELIVERY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isValidDeliveryId(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && DELIVERY_UUID_RE.test(value);
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (signatureHeader === null) return false;
  const match = SIGNATURE_RE.exec(signatureHeader.trim());
  if (match === null) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const presented = Buffer.from(match[1] as string, "hex");
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

export const PULL_REQUEST_ACTIONS = [
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
] as const;

export type PullRequestAction = (typeof PULL_REQUEST_ACTIONS)[number];

const RepoRefSchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().min(1).max(512),
});

const PullRequestWebhookSchema = z.object({
  action: z.string().min(1),
  pull_request: z.object({
    number: z.number().int().positive(),
    draft: z.boolean(),
    head: z.object({
      sha: z.string().regex(HEX40_RE),
      repo: RepoRefSchema.nullish(),
    }),
    base: z.object({
      sha: z.string().regex(HEX40_RE),
      repo: RepoRefSchema,
    }),
  }),
  repository: RepoRefSchema,
  installation: z
    .object({ id: z.number().int().positive() })
    .nullish(),
});

export interface NormalizedPullRequestEvent {
  action: string;
  pullNumber: number;
  draft: boolean;
  baseSha: string;
  headSha: string;
  baseRepositoryId: number;
  /** Null for deleted forks. */
  headRepositoryId: number | null;
  repositoryId: number;
  repositoryFullName: string;
  installationId: number | null;
}

export type WebhookClassification =
  | { kind: "pull_request"; event: NormalizedPullRequestEvent }
  | {
      kind: "closed";
      repositoryId: number;
      pullNumber: number;
      headSha: string;
    }
  | { kind: "ignored" };

export class WebhookPayloadError extends Error {
  readonly reason: "malformed" | "event_mismatch";
  constructor(reason: "malformed" | "event_mismatch", message: string) {
    super(message);
    this.name = "WebhookPayloadError";
    this.reason = reason;
  }
}

/**
 * Classify a verified delivery. Throws WebhookPayloadError on malformed
 * payloads or header/payload event mismatch; non-pull_request events and
 * non-actionable actions classify as ignored (acknowledge, no work).
 */
export function classifyWebhookDelivery(
  eventHeader: string,
  payload: unknown,
): WebhookClassification {
  if (eventHeader !== "pull_request") {
    return { kind: "ignored" };
  }
  if (
    payload !== null &&
    typeof payload === "object" &&
    "pull_request" in payload &&
    typeof (payload as { action?: unknown }).action !== "string"
  ) {
    throw new WebhookPayloadError(
      "event_mismatch",
      "Webhook payload action is missing or invalid.",
    );
  }
  const parsed = PullRequestWebhookSchema.safeParse(payload);
  if (!parsed.success) {
    throw new WebhookPayloadError(
      "malformed",
      "Webhook payload is malformed.",
    );
  }
  const data = parsed.data;
  if (data.action === "closed") {
    // Lifecycle event (ADR-034 review): supersedes held/queued records
    // for the PR at acceptance so closed drafts never leak inbox slots.
    return {
      kind: "closed",
      repositoryId: data.repository.id,
      pullNumber: data.pull_request.number,
      headSha: data.pull_request.head.sha,
    };
  }
  const actionable = (PULL_REQUEST_ACTIONS as readonly string[]).includes(
    data.action,
  );
  if (!actionable) {
    return { kind: "ignored" };
  }
  const pr = data.pull_request;
  return {
    kind: "pull_request",
    event: {
      action: data.action,
      pullNumber: pr.number,
      draft: pr.draft,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      baseRepositoryId: pr.base.repo.id,
      headRepositoryId: pr.head.repo?.id ?? null,
      repositoryId: data.repository.id,
      repositoryFullName: data.repository.full_name,
      installationId: data.installation?.id ?? null,
    },
  };
}
