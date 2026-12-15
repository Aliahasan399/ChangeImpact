import { describe, expect, it, vi } from "vitest";
import {
  publishDelivery,
  type PublicationPorts,
  type PublicationRecordView,
} from "../src/publisher.js";
import { prCommentMarker } from "../src/comment.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function record(
  overrides: Partial<PublicationRecordView> = {},
): PublicationRecordView {
  return {
    deliveryId: "123e4567-e89b-42d3-a456-426614174000",
    installationId: 77,
    repositoryId: 111,
    pullNumber: 12,
    headSha: SHA_B,
    baseSha: SHA_A,
    state: "completed",
    runId: null,
    semanticKey: "c".repeat(64),
    checkRunId: null,
    commentId: null,
    publishedAt: null,
    annotationsSent: null,
    effectiveConfig: null,
    outcome: { kind: "unsupported", reason: "no-binding", conclusion: "neutral" },
    ...overrides,
  };
}

function fakePorts(): PublicationPorts & {
  updates: Array<Record<string, unknown>>;
  createdComments: string[];
  updatedComments: Array<{ id: number; body: string }>;
} {
  const updates: Array<Record<string, unknown>> = [];
  const createdComments: string[] = [];
  const updatedComments: Array<{ id: number; body: string }> = [];
  return {
    updates,
    createdComments,
    updatedComments,
    getToken: async () => "tok",
    getPullRequestHead: async () => ({ headSha: SHA_B, baseSha: SHA_A }),
    listIssueComments: async () => [],
    getIssueComment: async () => null,
    createIssueComment: async (_t, _r, _p, body) => {
      createdComments.push(body);
      return { id: 501 };
    },
    updateIssueComment: async (_t, _r, id, body) => {
      updatedComments.push({ id, body });
    },
    listCheckRuns: async () => [],
    createCheckRun: async () => ({ id: 9001 }),
    updateCheckRun: async () => undefined,
    loadReports: async () => null,
    updateDelivery: async (_id, patch) => {
      updates.push(patch as Record<string, unknown>);
    },
  };
}

describe("publishDelivery", () => {
  it("supersedes when the PR head moved and touches nothing", async () => {
    const ports = fakePorts();
    ports.getPullRequestHead = async () => ({ headSha: "d".repeat(40), baseSha: SHA_A });
    const createSpy = vi.spyOn(ports, "createIssueComment");
    const outcome = await publishDelivery(record(), ports, {
      failOn: "high",
      prCommentMaxFindings: 10,
    });
    expect(outcome.kind).toBe("superseded");
    expect(createSpy).not.toHaveBeenCalled();
    expect(ports.updates).toContainEqual({ state: "superseded" });
  });

  it("is a no-op when already published", async () => {
    const ports = fakePorts();
    const tokenSpy = vi.spyOn(ports, "getToken");
    const outcome = await publishDelivery(
      record({ publishedAt: "2026-01-01T00:00:00.000Z" }),
      ports,
      { failOn: "high", prCommentMaxFindings: 10 },
    );
    expect(outcome.kind).toBe("already-published");
    expect(tokenSpy).not.toHaveBeenCalled();
  });

  it("returns pending without an outcome", async () => {
    const ports = fakePorts();
    const outcome = await publishDelivery(record({ outcome: null }), ports, {
      failOn: "high",
      prCommentMaxFindings: 10,
    });
    expect(outcome.kind).toBe("pending");
  });

  it("recovers the bot comment by marker list-search after a crash", async () => {
    const ports = fakePorts();
    const marker = prCommentMarker(111, 12);
    ports.listIssueComments = async () => [
      { id: 777, body: `human quoting ${marker}`, authorLogin: "alice" },
      { id: 778, body: `${marker}\nold body`, authorLogin: "changeimpact[bot]" },
    ];
    const outcome = await publishDelivery(record(), ports, {
      failOn: "high",
      prCommentMaxFindings: 10,
    });
    expect(outcome.kind).toBe("published");
    expect(ports.createdComments).toHaveLength(0);
    expect(ports.updatedComments).toEqual([
      expect.objectContaining({ id: 778 }),
    ]);
    expect(ports.updates).toContainEqual({ commentId: 778 });
  });

  it("marks published without sending when installation is missing", async () => {
    const ports = fakePorts();
    const tokenSpy = vi.spyOn(ports, "getToken");
    const outcome = await publishDelivery(
      record({ installationId: null }),
      ports,
      { failOn: "high", prCommentMaxFindings: 10 },
    );
    expect(outcome.kind).toBe("published");
    expect(tokenSpy).not.toHaveBeenCalled();
    expect(ports.updates.some((u) => "publishedAt" in u)).toBe(true);
  });
});
