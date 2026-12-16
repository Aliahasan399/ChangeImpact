import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  classifyWebhookDelivery,
  isValidDeliveryId,
  verifyWebhookSignature,
} from "../src/webhook.js";

const SECRET = "test-webhook-secret";
function sign(body: string | Buffer): string {
  return `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function prPayload(action: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    action,
    pull_request: {
      number: 12,
      draft: false,
      head: { sha: SHA_B, repo: { id: 555, full_name: "fork/repo" } },
      base: { sha: SHA_A, repo: { id: 111, full_name: "owner/repo" } },
      ...overrides,
    },
    repository: { id: 111, full_name: "owner/repo" },
    installation: { id: 77 },
  };
}

describe("verifyWebhookSignature", () => {
  it("accepts a correct signature over exact bytes incl. unicode", () => {
    const body = Buffer.from('{"snowman":"☃","a":1}', "utf8");
    expect(verifyWebhookSignature(body, sign(body), SECRET)).toBe(true);
    expect(verifyWebhookSignature(body, sign("other"), SECRET)).toBe(false);
  });

  it("rejects missing, malformed, SHA-1, and wrong-length signatures", () => {
    const body = Buffer.from("{}");
    expect(verifyWebhookSignature(body, null, SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "sha1=abc", SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "sha256=xyz", SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, `sha256=${"a".repeat(63)}`, SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, sign(body), "wrong-secret")).toBe(false);
  });
});

describe("delivery id validation", () => {
  it("accepts UUID form and rejects junk", () => {
    expect(isValidDeliveryId("123e4567-e89b-42d3-a456-426614174000")).toBe(true);
    expect(isValidDeliveryId("not-a-uuid")).toBe(false);
    expect(isValidDeliveryId(null)).toBe(false);
    expect(isValidDeliveryId("")).toBe(false);
  });
});

describe("classifyWebhookDelivery", () => {
  it("normalizes actionable pull_request events", () => {
    const result = classifyWebhookDelivery("pull_request", prPayload("synchronize"));
    expect(result.kind).toBe("pull_request");
    if (result.kind === "pull_request") {
      expect(result.event).toEqual({
        action: "synchronize",
        pullNumber: 12,
        draft: false,
        baseSha: SHA_A,
        headSha: SHA_B,
        baseRepositoryId: 111,
        headRepositoryId: 555,
        repositoryId: 111,
        repositoryFullName: "owner/repo",
        installationId: 77,
      });
    }
  });

  it("ignores non-actionable actions and non-PR events", () => {
    expect(classifyWebhookDelivery("pull_request", prPayload("closed"))).toEqual({
      kind: "closed",
      repositoryId: 111,
      pullNumber: 12,
      headSha: SHA_B,
    });
    expect(classifyWebhookDelivery("pull_request", prPayload("converted_to_draft")).kind).toBe("ignored");
    expect(classifyWebhookDelivery("push", { action: "x" }).kind).toBe("ignored");
  });

  it("handles draft flag and deleted-fork head repo", () => {
    const payload = prPayload("opened", {
      draft: true,
      head: { sha: SHA_B, repo: null },
    }) as { pull_request: { head: unknown } };
    payload.pull_request.head = { sha: SHA_B, repo: null };
    const result = classifyWebhookDelivery("pull_request", payload);
    expect(result.kind).toBe("pull_request");
    if (result.kind === "pull_request") {
      expect(result.event.draft).toBe(true);
      expect(result.event.headRepositoryId).toBeNull();
    }
  });

  it("throws WebhookPayloadError on malformed payloads", () => {
    expect(() => classifyWebhookDelivery("pull_request", { action: "opened" })).toThrowError(
      expect.objectContaining({ reason: "malformed" }),
    );
    expect(() =>
      classifyWebhookDelivery("pull_request", prPayload("opened", { number: -1 })),
    ).toThrowError(expect.objectContaining({ reason: "malformed" }));
  });
});
