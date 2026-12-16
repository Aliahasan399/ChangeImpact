import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PostgresServerStore } from "@changeimpact/postgres-store";
import { afterAll, describe, expect, it } from "vitest";
import {
  executeServerMigrateStorage,
  executeServerTokenCreate,
  executeServerTokenList,
  executeServerTokenRevoke,
} from "../src/index.js";

/**
 * PostgreSQL token bootstrap (ADR-035 A4): the first admin token
 * against a fresh Postgres deployment is minted through the CLI.
 * Skipped unless a migrated database URL is provided.
 */

const DATABASE_URL =
  process.env["CHANGEIMPACT_TEST_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const describePg = DATABASE_URL ? describe : describe.skip;

describePg("server token commands against PostgreSQL", () => {
  let dir: string;

  afterAll(async () => {
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("mints, lists, verifies, and revokes tokens in PostgreSQL only", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-pg-token-"));
    const printed: string[] = [];
    const created = await executeServerTokenCreate({
      scopes: "admin,repo:read",
      label: "pg-bootstrap",
      dataDir: dir,
      databaseUrl: DATABASE_URL as string,
      print: (text) => printed.push(text),
      audit: () => undefined,
    });
    expect(created.rawToken).toMatch(/^ci_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/u);

    const store = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    try {
      const principal = await store.verifyToken(created.rawToken);
      expect(principal?.scopes).toEqual(
        expect.arrayContaining(["admin", "repo:read"]),
      );
      // Token ops are dual-sunk into AuditEvent (A12).
      expect(
        (await store.listAuditEvents(20)).some(
          (e) => e.event === "token.created" && e.tokenId === created.tokenId,
        ),
      ).toBe(true);
      const tokens = await store.listTokens(principal?.workspaceId ?? "");
      const record = tokens.find((t) => t.tokenId === created.tokenId);
      expect(record?.secretHash).not.toContain(
        created.rawToken.split(".")[1],
      );
    } finally {
      await store.close();
    }

    const listed: string[] = [];
    await executeServerTokenList({
      dataDir: dir,
      databaseUrl: DATABASE_URL as string,
      print: (text) => listed.push(text),
    });
    expect(listed.join("")).toContain(created.tokenId);
    expect(listed.join("")).not.toContain(created.rawToken);

    await executeServerTokenRevoke({
      tokenId: created.tokenId,
      dataDir: dir,
      databaseUrl: DATABASE_URL as string,
      print: () => undefined,
      audit: () => undefined,
    });
    const verifyStore = new PostgresServerStore({
      connectionString: DATABASE_URL as string,
      dataDir: dir,
    });
    try {
      expect(await verifyStore.verifyToken(created.rawToken)).toBeNull();
      expect(
        (await verifyStore.listAuditEvents(20)).some(
          (e) => e.event === "token.revoked" && e.tokenId === created.tokenId,
        ),
      ).toBe(true);
    } finally {
      await verifyStore.close();
    }
  });

});

// Fail-closed selection needs no database, so it runs unconditionally.
describe("server token storage selection", () => {
  it("env-selected postgres without DATABASE_URL fails closed", async () => {
    await expect(
      executeServerTokenCreate({
        scopes: "admin",
        env: { CHANGEIMPACT_STORAGE: "postgres" },
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("unknown CHANGEIMPACT_STORAGE fails closed instead of using the file store", async () => {
    await expect(
      executeServerTokenCreate({
        scopes: "admin",
        env: { CHANGEIMPACT_STORAGE: "postgre" },
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("migrate-storage requires exactly one of --dry-run/--apply", async () => {
    await expect(
      executeServerMigrateStorage({ print: () => undefined }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeServerMigrateStorage({
        dryRun: true,
        apply: true,
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("migrate-storage rejects a relative --source", async () => {
    await expect(
      executeServerMigrateStorage({
        dryRun: true,
        source: "relative/path",
        databaseUrl: "postgresql://unused",
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("migrate-storage requires PostgreSQL selection", async () => {
    await expect(
      executeServerMigrateStorage({
        dryRun: true,
        source: path.join(os.tmpdir(), "changeimpact-mig-cli-test-none"),
        env: {},
        print: () => undefined,
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});
