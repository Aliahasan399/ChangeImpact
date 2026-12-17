import { describe, expect, it } from "vitest";
import {
  executeServerBackup,
  executeServerRestore,
} from "../src/index.js";

describe("server backup/restore CLI argument validation", () => {
  it("requires absolute artifact/output paths for backup before touching PostgreSQL", async () => {
    await expect(
      executeServerBackup({
        databaseUrl: "postgresql://unused:unused@127.0.0.1:1/unused",
        artifactsDir: "relative/artifacts",
        out: "/tmp/backup-out",
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeServerBackup({
        databaseUrl: "postgresql://unused:unused@127.0.0.1:1/unused",
        artifactsDir: "/tmp/artifacts",
        out: "relative/out",
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });

  it("requires absolute backup and artifact paths for restore", async () => {
    await expect(
      executeServerRestore({
        backup: "relative/backup",
        targetDatabaseUrl: "postgresql://unused:unused@127.0.0.1:1/unused",
        artifactsDir: "/tmp/restore-artifacts",
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
    await expect(
      executeServerRestore({
        backup: "/tmp/backup",
        targetDatabaseUrl: "postgresql://unused:unused@127.0.0.1:1/unused",
        artifactsDir: "relative/artifacts",
      }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});
