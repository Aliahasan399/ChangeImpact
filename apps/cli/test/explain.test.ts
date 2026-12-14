import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  buildFindingPayload,
  type ExplanationProvider,
} from "@changeimpact/ai";
import {
  discoverRepositoryLayout,
  resolveRepositoryIdentity,
} from "@changeimpact/git-intel";
import type { ImpactReport } from "@changeimpact/report";
import { parseImpactReport } from "@changeimpact/report";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAiConsent, executeExplain } from "../src/index.js";

let baseDir: string;
let repoDir: string;
let configDir: string;
let reportPath: string;
let report: ImpactReport;
let findingId: string;
let servers: http.Server[] = [];

function aiEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CHANGEIMPACT_CONFIG_DIR: configDir,
    CHANGEIMPACT_AI_ENABLED: "1",
    CHANGEIMPACT_AI_WORKSPACE_POLICY: "allow",
    CHANGEIMPACT_AI_PROVIDER_KIND: "local",
    CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:11434/v1",
    CHANGEIMPACT_AI_MODEL: "test-model",
    ...overrides,
  };
}

async function loadGoldenReport(): Promise<ImpactReport> {
  const raw = await fs.readFile(
    path.resolve(
      process.cwd(),
      "fixtures/fixture-e/expected-impact-report.json",
    ),
    "utf8",
  );
  const layout = await discoverRepositoryLayout(repoDir);
  const repositoryId = resolveRepositoryIdentity(layout.root).id;
  const substituted = raw
    .replaceAll("ANALYSIS_ID", "a".repeat(64))
    .replaceAll("REPOSITORY_ID", repositoryId)
    .replaceAll("ARTIFACT_DIGEST", "c".repeat(64))
    .replaceAll("GIT_VERSION", "2.55.0");
  return parseImpactReport(JSON.parse(substituted) as unknown);
}

function validContentFor(targetReport: ImpactReport, id: string): string {
  const built = buildFindingPayload(targetReport, id, {
    maxPayloadBytes: 16384,
  });
  const firstEvidence = built.payload.evidence[0];
  if (firstEvidence === undefined) throw new Error("expected evidence");
  return JSON.stringify({
    summary: "mock summary",
    mechanism: "mock mechanism",
    riskRationale: "mock rationale",
    caveats: ["mock caveat"],
    claims: [
      { text: "mock claim", evidenceIds: [firstEvidence.id] },
    ],
  });
}

function mockProvider(content: string): ExplanationProvider {
  return {
    id: "openai-compatible:local",
    kind: "local",
    endpointIdentity: "http://127.0.0.1:11434/v1",
    model: "test-model",
    explain: async () => ({ content, finishReason: "stop" }),
  };
}

beforeEach(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-explain-"));
  repoDir = path.join(baseDir, "repo");
  configDir = path.join(baseDir, "config");
  await fs.mkdir(repoDir, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], {
    cwd: repoDir,
    shell: false,
    encoding: "utf8",
  });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  report = await loadGoldenReport();
  if (report.schemaVersion !== "1.1") throw new Error("expected 1.1");
  const assessment = report.riskAssessments[0];
  if (assessment === undefined) throw new Error("expected assessment");
  findingId = assessment.findingId;
  reportPath = path.join(baseDir, "report.json");
  await fs.writeFile(reportPath, JSON.stringify(report), "utf8");
});

afterEach(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  servers = [];
  await fs.rm(baseDir, { recursive: true, force: true });
});

async function grantTestConsent(env: NodeJS.ProcessEnv = aiEnv()): Promise<void> {
  await executeAiConsent({
    repo: repoDir,
    yes: true,
    env,
    print: () => undefined,
  });
}

describe("explain fallback and dry-run (no network)", () => {
  it("default mode returns the deterministic fallback artifact", async () => {
    const printed: string[] = [];
    const result = await executeExplain({
      run: reportPath,
      finding: findingId,
      env: aiEnv({ CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:9" }),
      print: (text) => printed.push(text),
    });
    expect(result.artifact?.status).toBe("deterministic-fallback");
    expect(printed.join("")).toContain(
      "Deterministic explanation (no AI involved).",
    );
    expect(printed.join("")).toContain("Risk rationale:");
  });

  it("dry-run previews payload bytes without provider contact", async () => {
    const printed: string[] = [];
    const result = await executeExplain({
      run: reportPath,
      finding: findingId,
      dryRun: true,
      env: aiEnv({ CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:9" }),
      print: (text) => printed.push(text),
    });
    expect(result.artifact).toBeNull();
    expect(result.dryRun?.preview.byteSize).toBeGreaterThan(0);
    const out = printed.join("");
    expect(out).toContain("Dry run — no provider request was made.");
    expect(out).toContain("Payload bytes:");
    expect(out).toContain("\"finding\"");
    // Pretty payload block keeps its structural newlines (MEDIUM-1 rest).
    expect(out).toContain("\n  \"schemaVersion\"");
    expect(out).not.toContain("�");
  });

  it("fallback text preserves structural newlines (MEDIUM-1 regression)", async () => {
    const printed: string[] = [];
    await executeExplain({
      run: reportPath,
      finding: findingId,
      env: aiEnv(),
      print: (text) => printed.push(text),
    });
    const out = printed.join("");
    expect(out).toContain("\nFinding:");
    expect(out).toContain("\nSummary:");
    expect(out).not.toContain("�");
  });

  it("dry-run honors --format json and tolerates broken provider env (LOW-2/LOW-5)", async () => {
    const printed: string[] = [];
    const result = await executeExplain({
      run: reportPath,
      finding: findingId,
      dryRun: true,
      format: "json",
      env: aiEnv({
        CHANGEIMPACT_AI_PROVIDER_KIND: "cloud",
        CHANGEIMPACT_AI_TIMEOUT_MS: "soon",
      }),
      print: (text) => printed.push(text),
    });
    expect(result.dryRun).not.toBeNull();
    const parsed = JSON.parse(printed.join("")) as {
      dryRun: boolean;
      preview: { byteSize: number };
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.preview.byteSize).toBeGreaterThan(0);
  });

  it("dry-run warns when configured budget differs from consented (MEDIUM-2)", async () => {
    await grantTestConsent();
    const printed: string[] = [];
    await executeExplain({
      run: reportPath,
      finding: findingId,
      dryRun: true,
      maxPayloadBytes: 8192,
      env: aiEnv(),
      print: (text) => printed.push(text),
    });
    expect(printed.join("")).toContain(
      "consented payload budget is 16384 bytes",
    );
  });

  it("rejects conflicting mode flags and bad inputs", async () => {
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        dryRun: true,
        allowAi: true,
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeExplain({
        run: reportPath,
        finding: "9".repeat(64),
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeExplain({
        run: path.join(baseDir, "missing.json"),
        finding: findingId,
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_REPO_NOT_FOUND" });
  });

  it("malformed and unsupported reports fail E_SCHEMA", async () => {
    const badPath = path.join(baseDir, "bad.json");
    await fs.writeFile(badPath, "{not json", "utf8");
    await expect(
      executeExplain({
        run: badPath,
        finding: findingId,
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_SCHEMA" });
    await fs.writeFile(
      badPath,
      JSON.stringify({ schemaVersion: "9.9" }),
      "utf8",
    );
    await expect(
      executeExplain({
        run: badPath,
        finding: findingId,
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_SCHEMA" });
  });
});

describe("explain --allow-ai gate chain", () => {
  it("without consent fails E_AI_CONSENT_REQUIRED and never calls the provider", async () => {
    let called = false;
    const provider: ExplanationProvider = {
      ...mockProvider(validContentFor(report, findingId)),
      explain: async () => {
        called = true;
        return { content: "{}", finishReason: "stop" };
      },
    };
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv(),
        providerOverride: provider,
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_CONSENT_REQUIRED" });
    expect(called).toBe(false);
  });

  it("gates-off beats garbage provider env (LOW-3 ordering)", async () => {
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv({
          CHANGEIMPACT_AI_ENABLED: "",
          CHANGEIMPACT_AI_PROVIDER_KIND: "cloud",
        }),
        providerOverride: mockProvider("{}"),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "E_AI_DISABLED",
      details: { reason: "feature-disabled" },
    });
  });

  it("provider override must match consent identity (LOW-1)", async () => {
    await grantTestConsent();
    const rogue: ExplanationProvider = {
      id: "openai-compatible:remote",
      kind: "remote",
      endpointIdentity: "https://evil.example/v1",
      model: "rogue-model",
      explain: async () => ({ content: "{}", finishReason: "stop" }),
    };
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv(),
        providerOverride: rogue,
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_PROVIDER_CONFIG" });
    // Identity-matching override still gets factory bounds enforced.
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        timeoutMs: 1,
        env: aiEnv(),
        providerOverride: mockProvider("{}"),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_PROVIDER_CONFIG" });
  });

  it("with gates off fails E_AI_DISABLED before consent", async () => {
    await grantTestConsent();
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv({ CHANGEIMPACT_AI_ENABLED: "" }),
        providerOverride: mockProvider("{}"),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_DISABLED" });
  });

  it("with consent and a mock provider returns an ai-generated artifact", async () => {
    await grantTestConsent();
    const printed: string[] = [];
    const result = await executeExplain({
      run: reportPath,
      finding: findingId,
      allowAi: true,
      format: "json",
      env: aiEnv(),
      providerOverride: mockProvider(validContentFor(report, findingId)),
      print: (text) => printed.push(text),
    });
    expect(result.artifact?.status).toBe("ai-generated");
    expect(result.artifact?.provider).toBe("openai-compatible:local");
    const parsed = JSON.parse(printed.join("")) as { status: string };
    expect(parsed.status).toBe("ai-generated");
  });

  it("revoked consent blocks the provider path", async () => {
    await grantTestConsent();
    const { executeAiRevoke } = await import("../src/index.js");
    await executeAiRevoke({
      repo: repoDir,
      env: aiEnv(),
      print: () => undefined,
    });
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv(),
        providerOverride: mockProvider("{}"),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "revoked" },
    });
  });

  it("propagates citation failures from the provider", async () => {
    await grantTestConsent();
    const bad = JSON.stringify({
      summary: "s",
      mechanism: "m",
      riskRationale: "r",
      caveats: [],
      claims: [{ text: "x", evidenceIds: ["ev-invented"] }],
    });
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        env: aiEnv(),
        providerOverride: mockProvider(bad),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_CITATION_INVALID" });
  });

  it("--repo mismatch fails closed as consent-required", async () => {
    await grantTestConsent();
    const otherRepo = path.join(baseDir, "other");
    await fs.mkdir(otherRepo, { recursive: true });
    const init = spawnSync("git", ["init", "-q"], {
      cwd: otherRepo,
      shell: false,
      encoding: "utf8",
    });
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
    await expect(
      executeExplain({
        run: reportPath,
        finding: findingId,
        allowAi: true,
        repo: otherRepo,
        env: aiEnv(),
        providerOverride: mockProvider("{}"),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "repository-mismatch" },
    });
  });
});

describe("spawned binary end-to-end", () => {
  // Async spawn (not spawnSync): the mock provider server lives in this
  // process, so the event loop must stay free while the child runs.
  function runCli(
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        shell: false,
        env,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (status) =>
        resolve({ status: status ?? -1, stdout, stderr }),
      );
    });
  }

  it("fallback and dry-run succeed with an unreachable provider configured", { timeout: 120_000 }, async () => {
    const env = aiEnv({ CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:9" });
    const fallback = await runCli(
      ["explain", "--run", reportPath, "--finding", findingId],
      env,
    );
    expect(fallback.status).toBe(0);
    expect(fallback.stdout).toContain("Deterministic explanation");
    const dry = await runCli(
      [
        "explain",
        "--run",
        reportPath,
        "--finding",
        findingId,
        "--dry-run",
      ],
      env,
    );
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("Dry run");
  });

  it("consent → allow-ai against a loopback mock provider → revoke blocks", { timeout: 120_000 }, async () => {
    const content = validContentFor(report, findingId);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;
    const env = aiEnv({
      CHANGEIMPACT_AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    });

    const consentRun = await runCli(
      ["ai", "consent", "--repo", repoDir, "--yes"],
      env,
    );
    expect(consentRun.status).toBe(0);

    const explainRun = await runCli(
      [
        "explain",
        "--run",
        reportPath,
        "--finding",
        findingId,
        "--allow-ai",
        "--format",
        "json",
      ],
      env,
    );
    expect(explainRun.status).toBe(0);
    const artifact = JSON.parse(explainRun.stdout) as {
      status: string;
      findingId: string;
    };
    expect(artifact.status).toBe("ai-generated");
    expect(artifact.findingId).toBe(findingId);

    const revokeRun = await runCli(["ai", "revoke", "--repo", repoDir], env);
    expect(revokeRun.status).toBe(0);
    const blocked = await runCli(
      [
        "explain",
        "--run",
        reportPath,
        "--finding",
        findingId,
        "--allow-ai",
      ],
      env,
    );
    expect(blocked.status).toBe(2);
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(true);
  });
});
