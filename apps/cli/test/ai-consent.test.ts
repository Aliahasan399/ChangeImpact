import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkConsent } from "@changeimpact/ai";
import {
  discoverRepositoryLayout,
  resolveRepositoryIdentity,
} from "@changeimpact/git-intel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAiConsent, executeAiRevoke } from "../src/index.js";

let baseDir: string;
let repoDir: string;
let configDir: string;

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

beforeEach(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-ai-cli-"));
  repoDir = path.join(baseDir, "repo");
  configDir = path.join(baseDir, "config");
  await fs.mkdir(repoDir, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], {
    cwd: repoDir,
    shell: false,
    encoding: "utf8",
  });
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  await fs.writeFile(path.join(repoDir, "index.ts"), "export const x = 1;\n", "utf8");
});

afterEach(async () => {
  await fs.rm(baseDir, { recursive: true, force: true });
});

async function readConsentFile(): Promise<string> {
  return fs.readFile(path.join(configDir, "ai-consent.json"), "utf8");
}

describe("ai consent command", () => {
  it("records consent outside the repository with --yes", { timeout: 120_000 }, async () => {
    const printed: string[] = [];
    const code = await executeAiConsent({
      repo: repoDir,
      yes: true,
      env: aiEnv(),
      print: (text) => printed.push(text),
    });
    expect(code).toBe(0);
    expect(printed.join("")).toContain("Maximum payload");
    expect(printed.join("")).toContain("openai-compatible:local");
    const storeText = await readConsentFile();
    expect(storeText).toContain("test-model");
    // Nothing consent-shaped lands in the analyzed repository.
    expect(existsSync(path.join(repoDir, "ai-consent.json"))).toBe(false);
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(true);
  });

  it("resolves the same repositoryId from a subdirectory (minting parity)", async () => {
    const subdir = path.join(repoDir, "src", "deep");
    await fs.mkdir(subdir, { recursive: true });
    await executeAiConsent({
      repo: subdir,
      yes: true,
      env: aiEnv(),
      print: () => undefined,
    });
    const layout = await discoverRepositoryLayout(repoDir);
    const expectedId = resolveRepositoryIdentity(layout.root).id;
    expect(await readConsentFile()).toContain(expectedId);
  });

  it("refuses when feature gates are off and records nothing", async () => {
    await expect(
      executeAiConsent({
        repo: repoDir,
        yes: true,
        env: aiEnv({ CHANGEIMPACT_AI_ENABLED: "" }),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_DISABLED" });
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(false);
  });

  it("non-interactive without --yes records nothing (usage error)", async () => {
    await expect(
      executeAiConsent({
        repo: repoDir,
        env: aiEnv(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(false);
  });

  it("interactive decline records nothing", async () => {
    const printed: string[] = [];
    const code = await executeAiConsent({
      repo: repoDir,
      env: aiEnv(),
      confirm: async () => false,
      print: (text) => printed.push(text),
    });
    expect(code).toBe(0);
    expect(printed.join("")).toContain("Consent not recorded.");
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(false);
  });

  it("rejects a config directory inside the repository", async () => {
    await expect(
      executeAiConsent({
        repo: repoDir,
        yes: true,
        env: aiEnv({ CHANGEIMPACT_CONFIG_DIR: path.join(repoDir, "cfg") }),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_AI_PROVIDER_CONFIG" });
  });

  it("a revocation during the prompt defeats the pending grant (HIGH-1)", async () => {
    await executeAiConsent({
      repo: repoDir,
      yes: true,
      env: aiEnv(),
      print: () => undefined,
    });
    await expect(
      executeAiConsent({
        repo: repoDir,
        env: aiEnv(),
        confirm: async () => {
          // Second terminal revokes while the user reads the preview.
          await executeAiRevoke({
            repo: repoDir,
            env: aiEnv(),
            print: () => undefined,
          });
          return true;
        },
        print: () => undefined,
      }),
    ).rejects.toMatchObject({
      code: "E_AI_CONSENT_REQUIRED",
      details: { reason: "revoked-during-grant" },
    });
    const layout = await discoverRepositoryLayout(repoDir);
    await expect(
      checkConsent(configDir, {
        repositoryId: resolveRepositoryIdentity(layout.root).id,
        providerKind: "local",
        providerId: "openai-compatible:local",
        endpointIdentity: "http://127.0.0.1:11434/v1",
        modelId: "test-model",
        promptVersion: "explain-finding@1.0.0",
        maxPayloadBytes: 16384,
      }),
    ).rejects.toMatchObject({ details: { reason: "revoked" } });
  });

  it("invalid env kind is rescued by an explicit flag (M4)", async () => {
    const code = await executeAiConsent({
      repo: repoDir,
      providerKind: "local",
      yes: true,
      env: aiEnv({ CHANGEIMPACT_AI_PROVIDER_KIND: "cloud" }),
      print: () => undefined,
    });
    expect(code).toBe(0);
    expect(await readConsentFile()).toContain("openai-compatible:local");
  });

  it("out-of-range payload budget fails before any preview (LOW)", async () => {
    const printed: string[] = [];
    await expect(
      executeAiConsent({
        repo: repoDir,
        maxPayloadBytes: 999999,
        yes: true,
        env: aiEnv(),
        print: (text) => printed.push(text),
      }),
    ).rejects.toMatchObject({ code: "E_AI_PROVIDER_CONFIG" });
    expect(printed.join("")).toBe("");
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(false);
  });

  it("revoke ignores garbage provider env vars (HIGH-2)", async () => {
    await executeAiConsent({
      repo: repoDir,
      yes: true,
      env: aiEnv(),
      print: () => undefined,
    });
    const code = await executeAiRevoke({
      repo: repoDir,
      env: aiEnv({
        CHANGEIMPACT_AI_PROVIDER_KIND: "cloud",
        CHANGEIMPACT_AI_TIMEOUT_MS: "soon",
        CHANGEIMPACT_AI_MAX_PAYLOAD_BYTES: "banana",
      }),
      print: () => undefined,
    });
    expect(code).toBe(0);
    const store = JSON.parse(await readConsentFile()) as {
      records: { revokedAt: string | null }[];
    };
    expect(store.records[0]?.revokedAt).not.toBeNull();
  });

  it("revoke by repository-id works after the checkout is gone (HIGH-3)", async () => {
    await executeAiConsent({
      repo: repoDir,
      yes: true,
      env: aiEnv(),
      print: () => undefined,
    });
    const layout = await discoverRepositoryLayout(repoDir);
    const repositoryId = resolveRepositoryIdentity(layout.root).id;
    await fs.rm(repoDir, { recursive: true, force: true });
    const printed: string[] = [];
    const code = await executeAiRevoke({
      repositoryId,
      env: aiEnv(),
      print: (text) => printed.push(text),
    });
    expect(code).toBe(0);
    expect(printed.join("")).toContain("revoked");
    const again: string[] = [];
    await executeAiRevoke({
      repositoryId,
      env: aiEnv(),
      print: (text) => again.push(text),
    });
    expect(again.join("")).toContain("already revoked");
  });

  it("revoke works offline even with feature gates off", async () => {
    await executeAiConsent({
      repo: repoDir,
      yes: true,
      env: aiEnv(),
      print: () => undefined,
    });
    const code = await executeAiRevoke({
      repo: repoDir,
      env: aiEnv({ CHANGEIMPACT_AI_ENABLED: "", CHANGEIMPACT_AI_WORKSPACE_POLICY: "" }),
      print: () => undefined,
    });
    expect(code).toBe(0);
    const store = JSON.parse(await readConsentFile()) as {
      records: { revokedAt: string | null }[];
    };
    expect(store.records[0]?.revokedAt).not.toBeNull();
  });
});

describe("spawned binary ai commands", () => {
  function runCli(args: string[], env: NodeJS.ProcessEnv) {
    const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
    return spawnSync(process.execPath, [cliPath, ...args], {
      shell: false,
      encoding: "utf8",
      env,
    });
  }

  it("consent --yes exits 0, revoke exits 0, missing --yes exits 2", { timeout: 120_000 }, async () => {
    const env = aiEnv();
    const consentRun = runCli(
      ["ai", "consent", "--repo", repoDir, "--yes"],
      env,
    );
    expect(consentRun.status).toBe(0);
    expect(consentRun.stdout).toContain("Consent recorded");
    expect(existsSync(path.join(configDir, "ai-consent.json"))).toBe(true);

    const revokeRun = runCli(["ai", "revoke", "--repo", repoDir], env);
    expect(revokeRun.status).toBe(0);
    expect(revokeRun.stdout).toContain("revoked");

    const noYesRun = runCli(["ai", "consent", "--repo", repoDir], env);
    expect(noYesRun.status).toBe(2);
  });
});
