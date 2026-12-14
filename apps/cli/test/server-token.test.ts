import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  executeServerTokenCreate,
  executeServerTokenList,
  executeServerTokenRevoke,
} from "../src/index.js";

let dir: string;
let auditLines: string[] = [];

function env(): NodeJS.ProcessEnv {
  return { ...process.env, CHANGEIMPACT_SERVER_DATA_DIR: dir };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-server-token-"));
  auditLines = [];
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("server token commands", () => {
  it("creates a token shown once; only its hash is persisted", async () => {
    const printed: string[] = [];
    const created = await executeServerTokenCreate({
      scopes: "repo:read,report:read",
      label: "ci-reader",
      env: env(),
      print: (text) => printed.push(text),
      audit: (line) => auditLines.push(line),
    });
    expect(created.rawToken).toMatch(/^ci_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);
    expect(printed.join("")).toContain(created.rawToken);
    const secret = created.rawToken.split(".")[1] ?? "";
    const fileText = await fs.readFile(path.join(dir, "tokens.json"), "utf8");
    expect(fileText).not.toContain(secret);
    expect(fileText).not.toContain(created.rawToken);
    expect(auditLines.join("\n")).toContain("token.created");
    expect(auditLines.join("\n")).not.toContain(secret);

    const store = new FileServerStore(dir);
    await store.init();
    expect(await store.verifyToken(created.rawToken)).not.toBeNull();
  });

  it("requires explicit valid scopes (no admin by default)", async () => {
    await expect(
      executeServerTokenCreate({ env: env(), print: () => undefined }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeServerTokenCreate({
        scopes: "root",
        env: env(),
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    const created = await executeServerTokenCreate({
      scopes: "repo:read",
      env: env(),
      print: () => undefined,
      audit: () => undefined,
    });
    expect(created.scopes).toEqual(["repo:read"]);
  });

  it("list shows ids/scopes only; revoke takes effect immediately", async () => {
    const created = await executeServerTokenCreate({
      scopes: "admin",
      env: env(),
      print: () => undefined,
      audit: () => undefined,
    });
    const listed: string[] = [];
    await executeServerTokenList({
      env: env(),
      print: (text) => listed.push(text),
    });
    expect(listed.join("")).toContain(created.tokenId);
    expect(listed.join("")).toContain("admin");
    expect(listed.join("")).not.toContain(created.rawToken);

    await executeServerTokenRevoke({
      tokenId: created.tokenId,
      env: env(),
      print: () => undefined,
      audit: (line) => auditLines.push(line),
    });
    expect(auditLines.join("\n")).toContain("token.revoked");
    const store = new FileServerStore(dir);
    await store.init();
    expect(await store.verifyToken(created.rawToken)).toBeNull();
  });

  it("spawned binary: create prints token once and exits 0", { timeout: 120_000 }, async () => {
    const cliPath = path.resolve(process.cwd(), "apps/cli/dist/index.js");
    const run = spawnSync(
      process.execPath,
      [
        cliPath,
        "server",
        "token",
        "create",
        "--scopes",
        "repo:read,admin",
        "--label",
        "spawned",
      ],
      { shell: false, encoding: "utf8", env: env() },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/Token: ci_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}/u);
    expect(run.stderr).toContain("token.created");
    const noScopes = spawnSync(
      process.execPath,
      [cliPath, "server", "token", "create"],
      { shell: false, encoding: "utf8", env: env() },
    );
    expect(noScopes.status).toBe(2);
  });
});
