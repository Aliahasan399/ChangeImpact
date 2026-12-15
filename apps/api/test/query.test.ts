import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

let dir: string;
let store: FileServerStore;
let repoDir: string;
let _adminToken: string;
let readerToken: string;
let workspaceId: string;
let apiRepositoryId: string;
let goldenImpact: string;
let goldenChange: string;

async function goldenTexts(): Promise<{ impact: string; change: string }> {
  const [impactRaw, changeRaw] = await Promise.all([
    fs.readFile(
      path.resolve(
        process.cwd(),
        "fixtures/fixture-e/expected-impact-report.json",
      ),
      "utf8",
    ),
    fs.readFile(
      path.resolve(
        process.cwd(),
        "fixtures/fixture-c/expected-change-report.json",
      ),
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

async function makeApp() {
  const config = loadApiConfig({ CHANGEIMPACT_SERVER_DATA_DIR: dir });
  const app = buildApp({ store, config, audit: () => undefined });
  await app.ready();
  return app;
}

async function seedCompletedRun(
  keyChar: string,
  mutateImpact?: (text: string) => string,
): Promise<string> {
  const created = await store.createRunIdempotent({
    workspaceId,
    apiRepositoryId,
    gitRepositoryId: "a".repeat(64),
    base: "base-sha",
    head: "head-sha",
    worktree: false,
    comparison: "direct",
    includeUntracked: false,
    requestHash: "b".repeat(64),
    idempotencyKeyHash: keyChar.repeat(64),
  });
  const runId = created.record.id;
  await store.transitionRun(workspaceId, runId, "running");
  await store.saveReports(
    runId,
    mutateImpact !== undefined ? mutateImpact(goldenImpact) : goldenImpact,
    goldenChange,
  );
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
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-query-"));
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
  store = new FileServerStore(dir);
  const meta = await store.init();
  workspaceId = meta.workspaceId;
  _adminToken = (
    await store.createToken({
      workspaceId,
      scopes: ["admin", "repo:read", "report:read"],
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
  const registered = await store.registerRepository({
    workspaceId,
    canonicalPath: repoDir,
    canonicalKey: repoDir,
    gitRepositoryId: "a".repeat(64),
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

describe("analysis list", () => {
  it("cursor-paginates newest-first with filters, rejecting tampered cursors", async () => {
    const app = await makeApp();
    const runIds: string[] = [];
    for (const key of ["c", "d", "e"]) runIds.push(await seedCompletedRun(key));
    const page1 = await app.inject({
      method: "GET",
      url: "/v1/analyses?limit=2",
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json() as {
      runs: { id: string }[];
      nextCursor: string | null;
      corruptRunCount: number;
    };
    expect(body1.runs).toHaveLength(2);
    expect(body1.nextCursor).not.toBeNull();
    const page2 = await app.inject({
      method: "GET",
      url: `/v1/analyses?limit=2&cursor=${encodeURIComponent(body1.nextCursor ?? "")}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(page2.statusCode).toBe(200);
    const body2 = page2.json() as { runs: { id: string }[]; nextCursor: string | null };
    expect(body2.runs).toHaveLength(1);
    expect(body2.nextCursor).toBeNull();
    const walked = [...body1.runs.map((r) => r.id), ...body2.runs.map((r) => r.id)];
    expect(new Set(walked).size).toBe(3);
    expect(new Set(walked)).toEqual(new Set(runIds));

    const tampered = await app.inject({
      method: "GET",
      url: `/v1/analyses?cursor=${encodeURIComponent((body1.nextCursor ?? "x").slice(0, -2) + "zz")}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(tampered.statusCode).toBe(400);

    const filtered = await app.inject({
      method: "GET",
      url: `/v1/analyses?status=completed&repositoryId=${apiRepositoryId}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect((filtered.json() as { runs: unknown[] }).runs).toHaveLength(3);
    const filteredOut = await app.inject({
      method: "GET",
      url: "/v1/analyses?status=failed",
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect((filteredOut.json() as { runs: unknown[] }).runs).toHaveLength(0);
    await app.close();
  });

  it("corrupt run records are skipped and counted per page (L5)", async () => {
    const app = await makeApp();
    const good = await seedCompletedRun("c");
    const bad = await seedCompletedRun("d");
    await fs.writeFile(
      path.join(dir, "runs", `${bad}.json`),
      "{corrupt",
      "utf8",
    );
    const res = await app.inject({
      method: "GET",
      url: "/v1/analyses",
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      runs: { id: string }[];
      corruptRunCount: number;
    };
    expect(body.runs.map((r) => r.id)).toContain(good);
    expect(body.runs.map((r) => r.id)).not.toContain(bad);
    expect(body.corruptRunCount).toBe(1);
    await app.close();
  });
});

describe("findings query API", () => {
  it("orders by risk desc, filters, and cursor-walks without duplicates", async () => {
    const app = await makeApp();
    const runId = await seedCompletedRun("c");
    const first = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings?limit=5`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(first.statusCode).toBe(200);
    const page1 = first.json() as {
      findings: { id: string; riskScore: number | null }[];
      nextCursor: string | null;
      total: number;
    };
    expect(page1.total).toBe(17);
    expect(page1.findings).toHaveLength(5);
    const scores = page1.findings.map((f) => f.riskScore ?? -1);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));

    const seen = page1.findings.map((f) => f.id);
    let cursor = page1.nextCursor;
    while (cursor !== null) {
      const next = await app.inject({
        method: "GET",
        url: `/v1/analyses/${runId}/findings?limit=5&cursor=${encodeURIComponent(cursor)}`,
        headers: { authorization: `Bearer ${readerToken}` },
      });
      const body = next.json() as typeof page1;
      seen.push(...body.findings.map((f) => f.id));
      cursor = body.nextCursor;
    }
    expect(new Set(seen).size).toBe(17);

    const highBand = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings?band=high`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    const highBody = highBand.json() as {
      findings: { riskBand: string | null }[];
    };
    expect(highBody.findings.length).toBeGreaterThan(0);
    expect(
      highBody.findings.every((f) => f.riskBand === "high"),
    ).toBe(true);

    const confident = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings?minConfidence=0.99`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(
      (confident.json() as { findings: { confidence: number }[] }).findings.every(
        (f) => f.confidence >= 0.99,
      ),
    ).toBe(true);

    const badCursor = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings?band=low&cursor=${encodeURIComponent(page1.nextCursor ?? "x")}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(badCursor.statusCode).toBe(400);
    await app.close();
  });

  it("finding detail composes risk, evidence path, recommendations, gaps", async () => {
    const app = await makeApp();
    const runId = await seedCompletedRun("c");
    const list = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings?limit=1`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    const firstId = (list.json() as { findings: { id: string }[] }).findings[0]
      ?.id;
    if (firstId === undefined) throw new Error("expected finding");
    const detail = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings/${firstId}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      finding: { id: string };
      riskAssessment: { score: number } | null;
      evidencePath: { evidence: unknown }[];
      recommendations: unknown[];
    };
    expect(body.finding.id).toBe(firstId);
    expect(body.riskAssessment?.score).toBeTypeOf("number");
    expect(body.evidencePath.length).toBeGreaterThan(0);

    const missing = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/findings/${"0".repeat(64)}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it("evidence endpoint serves rows and 404s cross-run ids", async () => {
    const app = await makeApp();
    const runId = await seedCompletedRun("c");
    const otherRunId = await seedCompletedRun("d", (text) => {
      const parsed = JSON.parse(text) as {
        evidence: { id: string }[];
      };
      const firstId = parsed.evidence[0]?.id ?? "";
      return text.replaceAll(firstId, "f".repeat(64));
    });
    const impact = JSON.parse(goldenImpact) as {
      evidence: { id: string }[];
    };
    const evidenceId = impact.evidence[0]?.id ?? "";
    const ok = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/evidence/${evidenceId}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: evidenceId });
    const cross = await app.inject({
      method: "GET",
      url: `/v1/analyses/${otherRunId}/evidence/${evidenceId}`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(cross.statusCode).toBe(404);
    await app.close();
  });

  it("non-completed runs answer 409 for findings/report/graph", async () => {
    const app = await makeApp();
    const seeded = await store.createRunIdempotent({
      workspaceId,
      apiRepositoryId,
      gitRepositoryId: "a".repeat(64),
      base: "b",
      head: "h",
      worktree: false,
      comparison: "direct",
      includeUntracked: false,
      requestHash: "b".repeat(64),
      idempotencyKeyHash: "f".repeat(64),
    });
    for (const suffix of ["findings", "report", "graph?rootId=x"]) {
      const res = await app.inject({
        method: "GET",
        url: `/v1/analyses/${seeded.record.id}/${suffix}`,
        headers: { authorization: `Bearer ${readerToken}` },
      });
      expect(res.statusCode, suffix).toBe(409);
    }
    await app.close();
  });
});

describe("report retrieval", () => {
  it("serves JSON, Markdown, and escaped HTML", async () => {
    const app = await makeApp();
    const runId = await seedCompletedRun("c", (text) => {
      const parsed = JSON.parse(text) as { gaps: { detail: string }[] };
      const gap = parsed.gaps[0];
      if (gap !== undefined) gap.detail = "<script>alert(1)</script>";
      return JSON.stringify(parsed);
    });
    const json = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/report?format=json`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(json.statusCode).toBe(200);
    expect(json.json()).toMatchObject({ schemaVersion: "1.1" });

    const md = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/report?format=md`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(md.statusCode).toBe(200);
    expect(md.headers["content-type"]).toContain("text/markdown");
    expect(md.body).toContain("# ChangeImpact analysis");

    const html = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/report?format=html`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-type"]).toContain("text/html");
    expect(html.body).not.toContain("<script>alert(1)</script>");
    expect(html.body).toContain("&lt;script&gt;");

    const bad = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/report?format=pdf`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(bad.statusCode).toBe(406);
    await app.close();
  });
});

describe("graph projection", () => {
  it("projects a bounded rooted subgraph with truthful truncation", async () => {
    const app = await makeApp();
    const runId = await seedCompletedRun("c");
    const impact = JSON.parse(goldenImpact) as {
      findings: { id: string }[];
    };
    const rootId = impact.findings[0]?.id ?? "";
    const graph = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=${encodeURIComponent(rootId)}&depth=2`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(graph.statusCode).toBe(200);
    const body = graph.json() as {
      kind: string;
      rootId: string;
      nodes: { id: string }[];
      edges: unknown[];
      truncated: boolean;
    };
    expect(body.kind).toBe("finding-evidence-projection");
    expect(body.rootId).toBe(`finding:${rootId}`);
    expect(body.nodes.some((n) => n.id === `finding:${rootId}`)).toBe(true);

    const capped = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=${encodeURIComponent(rootId)}&depth=4&nodeLimit=3`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    const cappedBody = capped.json() as {
      nodes: unknown[];
      truncated: boolean;
      omittedNodes: number;
    };
    expect(cappedBody.nodes.length).toBeLessThanOrEqual(3);
    expect(cappedBody.truncated).toBe(true);
    expect(cappedBody.omittedNodes).toBeGreaterThan(0);

    const unknown = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=no-such-node`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(unknown.statusCode).toBe(404);

    const tooDeep = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=${encodeURIComponent(rootId)}&depth=9`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(tooDeep.statusCode).toBe(400);

    const shallow = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=${encodeURIComponent(rootId)}&depth=0`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    const shallowBody = shallow.json() as { nodes: unknown[]; edges: unknown[] };
    expect(shallowBody.nodes).toHaveLength(1);
    expect(shallowBody.edges).toHaveLength(0);

    const byPath = await app.inject({
      method: "GET",
      url: `/v1/analyses/${runId}/graph?rootId=${encodeURIComponent("src/core.ts")}&depth=1`,
      headers: { authorization: `Bearer ${readerToken}` },
    });
    expect(byPath.statusCode).toBe(200);
    expect((byPath.json() as { rootId: string }).rootId).toMatch(/^target:/u);
    await app.close();
  });
});
