import { describe, expect, it } from "vitest";
import { loadApiConfig } from "../src/config.js";

const DATA_DIR =
  process.platform === "win32" ? "C:\\data\\ci-server" : "/tmp/ci-server";

describe("storage selection (ADR-035 R-A)", () => {
  it("defaults to the file adapter", () => {
    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: DATA_DIR,
    });
    expect(config.storage).toBe("file");
    expect(config.databaseUrl).toBeUndefined();
  });

  it("selects postgres only with an explicit DATABASE_URL", () => {
    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: DATA_DIR,
      CHANGEIMPACT_STORAGE: "postgres",
      DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/ci",
    });
    expect(config.storage).toBe("postgres");
    expect(config.databaseUrl).toContain("127.0.0.1");
  });

  it("fails closed for postgres without DATABASE_URL", () => {
    expect(() =>
      loadApiConfig({
        CHANGEIMPACT_SERVER_DATA_DIR: DATA_DIR,
        CHANGEIMPACT_STORAGE: "postgres",
      }),
    ).toThrowError(/DATABASE_URL is required/u);
  });

  it("rejects unknown storage values", () => {
    expect(() =>
      loadApiConfig({
        CHANGEIMPACT_SERVER_DATA_DIR: DATA_DIR,
        CHANGEIMPACT_STORAGE: "sqlite",
      }),
    ).toThrowError(/CHANGEIMPACT_STORAGE/u);
  });

  it("ignores DATABASE_URL in file mode", () => {
    const config = loadApiConfig({
      CHANGEIMPACT_SERVER_DATA_DIR: DATA_DIR,
      CHANGEIMPACT_STORAGE: "file",
      DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/ci",
    });
    expect(config.storage).toBe("file");
    expect(config.databaseUrl).toBeUndefined();
  });
});
