import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  consentIdentityFor,
  resolveAiEnvSettings,
  resolveProviderSettings,
  type ExplanationProvider,
  type ProviderResponse,
} from "@changeimpact/ai";
import { ChangeImpactError } from "@changeimpact/core";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let store: FileServerStore;
let repoDir: string;
let adminToken: string;
let readerToken: string;
let aiToken: string;
let workspaceId: string;
let apiRepositoryId: string;
let goldenImpact: string;
let goldenChange: string;
let firstFindingId: string;
let firstEvidenceId: string;

// Golden fixture substitutes REPOSITORY_ID with "b"×64 (report scan id).
const GIT_REPO_ID = "b".repeat(64);
const AI_ENV: Record<string, string> = {
  CHANGEIMPACT_AI_ENABLED: "1",
  CHANGEIMPACT_AI_WORKSPACE_POLICY: "allow",
  CHANGEIMPACT_AI_PROVIDER_KIND: "local",
  CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:11434",
  CHANGEIMPACT_AI_MODEL: "test-model",
};

async function goldenTexts(): Promise<{ impact: string; change: string }> {
  const [impactRaw, changeRaw] = await Promise.all([
    fs.readFile(
      path.resolve(process.cwd(), "fixtures/fixture-e/expected-impact-report.json"),
      "utf8",
    ),
    fs.readFile(
      path.resolve(process.cwd(), "fixtures/fixture-c/expected-change-report.json"),
      "utf8",
    ),
  ]);
  const sub = (text: string): string =>
    text
      .replaceAll("ANALYSIS_ID", "a".repeat(64))
      .replaceAll("REPOSITORY_ID", "b".repeat(64))
      .replaceAll("ARTIFACT_DIGEST", "c".repeat(64))
      .replaceAll("GIT_VERSION", "2.55.0");
  return { impact: sub(impactRaw), change: sub(changeRaw) };
}

function fakeProvider(): ExplanationProvider {
  const envSettings = resolveAiEnvSettings({
    ...AI_ENV,
    CHANGEIMPACT_CONFIG_DIR: path.join(dir, "ai"),
  });
  const identity = consentIdentityFor(
    resolveProviderSettings({}, envSettings),
  );
  return {
    id: identity.providerId,
    kind: identity.providerKind,
    endpointIdentity: identity.endpointIdentity,
    model: identity.modelId,
    async explain(): Promise<ProviderResponse> {
      return {
        content: JSON.stringify({
          summary: "Test explanation summary.",
          mechanism: "Test mechanism describing the change path.",
          riskRationale: "Test rationale tied to evidence.",
          caveats: ["Test caveat."],
          claims: [
            {
              text: "The finding is supported by traced evidence.",
              evidenceIds: [firstEvidenceId],
            },
          ],
        }),
        finishReason: "stop",
      };
    },
  };
}

async function makeApp(
  aiEnabled: boolean,
  override?: ExplanationProvider,
) {
  const config = loadApiConfig({
    CHANGEIMPACT_SERVER_DATA_DIR: dir,
    ...(aiEnabled ? AI_ENV : {}),
  });
  const app = buildApp({
    store,
    config,
    audit: () => undefined,
    ...(aiEnabled
      ? { aiProviderOverride: override ?? fakeProvider() }
      : {}),
  });
  await app.ready();
  return app;
}

function payload(findingId: string): { findingId: string; confirm: true } {
  return { findingId, confirm: true };
}

async function seedCompletedRun(): Promise<string> {
  const created = await store.createRunIdempotent({
    workspaceId,
    apiRepositoryId,
    gitRepositoryId: GIT_REPO_ID,
    base: "base-sha",
    head: "head-sha",
    worktree: false,
    comparison: "direct",
    includeUntracked: false,
    requestHash: "b".repeat(64),
    idempotencyKeyHash: "d".repeat(64),
  });
  const runId = created.record.id;
  await store.transitionRun(workspaceId, runId, "running");
  await store.saveReports(runId, goldenImpact, goldenChange);
  await store.transitionRun(workspaceId, runId, "completed", {
    completedAt: new Date().toISOString(),
    analysisId: "a".repeat(64),
    partial: false,
    summary: {
      findingCount: 17,
      evidenceCount: 21,
      gapCount: 1,
      recommendationCount: 8,
      testGapCount: 10,
      riskAssessmentCount: 11,
    },
  });
  return runId;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-ai-"));
  repoDir = path.join(dir, "repo");
  await fs.mkdir(repoDir, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], {
    cwd: repoDir,
    shell: false,
    encoding: "utf8",
  });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  const texts = await goldenTexts();
  goldenImpact = texts.impact;
  goldenChange = texts.change;
  const parsed = JSON.parse(goldenImpact) as {
    findings: Array<{ id: string; evidenceRefs: string[] }>;
  };
  firstFindingId = parsed.findings[0]?.id ?? "";
  firstEvidenceId = parsed.findings[0]?.evidenceRefs[0] ?? "";
  store = new FileServerStore(dir);
  const meta = await store.init();
  workspaceId = meta.workspaceId;
  adminToken = (
    await store.createToken({
      workspaceId,
      scopes: ["admin", "repo:read", "report:read", "ai:invoke"],
      label: "admin",
      expiresAt: null,
    })
  ).rawToken;
  readerToken = (
    await store.createToken({
      workspaceId,
      scopes: ["repo:read", "report:read"],
      label: "reader",
      expiresAt: null,
    })
  ).rawToken;
  aiToken = (
    await store.createToken({
      workspaceId,
      scopes: ["ai:invoke"],
      label: "ai",
      expiresAt: null,
    })
  ).rawToken;
  const registered = await store.registerRepository({
    workspaceId,
    canonicalPath: repoDir,
    canonicalKey: repoDir,
    gitRepositoryId: GIT_REPO_ID,
    displayName: "repo",
  });
  apiRepositoryId = registered.record.id;
});

afterEach(async () => {
  await fs.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
});

describe("server AI consent", () => {
  it("reports disabled state by default and refuses grants", async () => {
    const app = await makeApp(false);
    const status = await app.inject({
      method: "GET",
      url: `/v1/ai/consent?repositoryId=${GIT_REPO_ID}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({
      repositoryId: GIT_REPO_ID,
      configured: false,
      present: false,
      valid: false,
      revoked: false,
      policyVersion: null,
    });
    const grant = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        repositoryId: GIT_REPO_ID,
        retentionAcknowledged: true,
      },
    });
    expect(grant.statusCode).toBe(403);
    expect(grant.json()).toMatchObject({ code: "ai_disabled" });
    await app.close();
  });

  it("404s consent status for unregistered repositories (no oracle)", async () => {
    const app = await makeApp(true);
    const res = await app.inject({
      method: "GET",
      url: "/v1/ai/consent?repositoryId=" + "f".repeat(64),
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("maps unsupported media types to a 415 problem (not 500)", async () => {
    const app = await makeApp(true);
    const res = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/x-changeimpact-test",
      },
      payload: "repositoryId=x",
    });
    expect(res.statusCode).toBe(415);
    expect(res.json()).toMatchObject({ code: "validation_failed" });
    await app.close();
  });

  it("enforces scopes and retention acknowledgement", async () => {
    const app = await makeApp(true);
    const aiOnlyStatus = await app.inject({
      method: "GET",
      url: `/v1/ai/consent?repositoryId=${GIT_REPO_ID}`,
      headers: { authorization: `Bearer ${aiToken}` },
    });
    expect(aiOnlyStatus.statusCode).toBe(403);
    const readerGrant = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${readerToken}` },
      payload: {
        repositoryId: GIT_REPO_ID,
        retentionAcknowledged: true,
      },
    });
    expect(readerGrant.statusCode).toBe(403);
    const noRetention = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { repositoryId: GIT_REPO_ID },
    });
    expect(noRetention.statusCode).toBe(400);
    const badRepo = await app.inject({
      method: "GET",
      url: "/v1/ai/consent?repositoryId=not-hex",
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(badRepo.statusCode).toBe(400);
    await app.close();
  });
});

describe("server AI explanations", () => {
  it("requires consent, then explains via the provider seam, and revoke closes the gate", async () => {
    const app = await makeApp(true);
    const runId = await seedCompletedRun();

    const before = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(before.statusCode).toBe(403);
    expect(before.json()).toMatchObject({ code: "ai_consent_required" });

    const grant = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        repositoryId: GIT_REPO_ID,
        retentionAcknowledged: true,
      },
    });
    expect(grant.statusCode).toBe(200);
    expect(grant.json()).toMatchObject({
      valid: true,
      present: true,
      revoked: false,
    });

    const noScope = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${readerToken}` },
      payload: payload(firstFindingId),
    });
    expect(noScope.statusCode).toBe(403);

    const explained = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(explained.statusCode).toBe(200);
    const artifact = explained.json() as {
      findingId: string;
      status: string;
      claims: Array<{ evidenceIds: string[] }>;
    };
    expect(artifact.findingId).toBe(firstFindingId);
    expect(artifact.status).toBe("ai-generated");
    expect(artifact.claims[0]?.evidenceIds).toContain(firstEvidenceId);

    const unknownFinding = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload("no-such-finding"),
    });
    expect(unknownFinding.statusCode).toBe(404);

    const revoke = await app.inject({
      method: "DELETE",
      url: `/v1/ai/consent?repositoryId=${GIT_REPO_ID}`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json()).toMatchObject({
      valid: false,
      present: true,
      revoked: true,
    });

    const after = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(after.statusCode).toBe(403);
    expect(after.json()).toMatchObject({ code: "ai_consent_required" });
    await app.close();
  });

  it("returns ai_disabled when server AI is off", async () => {
    const app = await makeApp(false);
    const runId = await seedCompletedRun();
    const res = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "ai_disabled" });
    await app.close();
  });

  it("requires the per-request confirm gate and provider identity match", async () => {
    const app = await makeApp(true);
    const runId = await seedCompletedRun();
    await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { repositoryId: GIT_REPO_ID, retentionAcknowledged: true },
    });
    const unconfirmed = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: { findingId: firstFindingId },
    });
    expect(unconfirmed.statusCode).toBe(400);
    const unknownRepoGrant = await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        repositoryId: "f".repeat(64),
        retentionAcknowledged: true,
      },
    });
    expect(unknownRepoGrant.statusCode).toBe(404);
    await app.close();

    const mismatched = { ...fakeProvider(), model: "other-model" };
    const app2 = await makeApp(true, mismatched);
    await app2.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { repositoryId: GIT_REPO_ID, retentionAcknowledged: true },
    });
    const refused = await app2.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: "ai_not_configured" });
    await app2.close();
  });

  it("maps provider failures to a fixed 502 without leaking secrets", async () => {
    const failing: ExplanationProvider = {
      ...fakeProvider(),
      async explain(): Promise<ProviderResponse> {
        throw new ChangeImpactError(
          "E_AI_NETWORK",
          "secret-token-xyzzy http://internal.example",
        );
      },
    };
    const app = await makeApp(true, failing);
    const runId = await seedCompletedRun();
    await app.inject({
      method: "POST",
      url: "/v1/ai/consent",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { repositoryId: GIT_REPO_ID, retentionAcknowledged: true },
    });
    const res = await app.inject({
      method: "POST",
      url: `/v1/analyses/${runId}/explanations`,
      headers: { authorization: `Bearer ${aiToken}` },
      payload: payload(firstFindingId),
    });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain("secret-token-xyzzy");
    expect(res.body).not.toContain("internal.example");
    await app.close();
  });
});
