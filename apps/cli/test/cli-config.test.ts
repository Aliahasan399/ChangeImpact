import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverCliConfig,
  extractStaticTsConfig,
  loadCliConfigFile,
  mergeCliConfig,
} from "../src/cli-config.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-cfg-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("JSON config", () => {
  it("loads a strict config and rejects unknown fields", async () => {
    const dir = tempDir();
    const file = path.join(dir, "changeimpact.config.json");
    writeFileSync(file, JSON.stringify({ failOn: "high", changedOnly: true }));
    await expect(loadCliConfigFile(file)).resolves.toEqual({
      failOn: "high",
      changedOnly: true,
    });
    writeFileSync(file, JSON.stringify({ surprise: 1 }));
    await expect(loadCliConfigFile(file)).rejects.toMatchObject({
      code: "E_CONFIG_INVALID",
    });
    writeFileSync(file, "{not json");
    await expect(loadCliConfigFile(file)).rejects.toMatchObject({
      code: "E_CONFIG_INVALID",
    });
    writeFileSync(file, JSON.stringify({ include: ["!src/**"] }));
    await expect(loadCliConfigFile(file)).rejects.toMatchObject({
      code: "E_CONFIG_INVALID",
    });
  });

  it("prefers .json over .ts during discovery", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "changeimpact.config.json"),
      JSON.stringify({ failOn: "low" }),
    );
    writeFileSync(
      path.join(dir, "changeimpact.config.ts"),
      'export const config = { failOn: "critical" };',
    );
    await expect(discoverCliConfig(dir)).resolves.toEqual({ failOn: "low" });
  });
});

describe("static TypeScript config extraction", () => {
  it("accepts the documented literal forms", () => {
    expect(
      extractStaticTsConfig(
        'export const config = { failOn: "high", changedOnly: true, maxFiles: 10, include: ["src/**"] };',
      ),
    ).toEqual({ failOn: "high", changedOnly: true, maxFiles: 10, include: ["src/**"] });
    expect(
      extractStaticTsConfig(
        'const config = { failOn: "low" as const }; export default config;',
      ),
    ).toEqual({ failOn: "low" });
    expect(extractStaticTsConfig("export default { maxDepth: -1 };")).toEqual({
      maxDepth: -1,
    });
    expect(
      extractStaticTsConfig(
        'export const config = { failOn: "medium" } satisfies Record<string, unknown>;',
      ),
    ).toEqual({ failOn: "medium" });
  });

  it("rejects executable or dynamic config with E_CONFIG_UNSUPPORTED", () => {
    const cases = [
      'import { x } from "./x.js"; export const config = { failOn: "high" };',
      'export const config = { failOn: String("high") };',
      'const v = "high"; export const config = { failOn: v };',
      'export const config = { failOn: "hi" + "gh" };',
      "export const config = { failOn: `high` };",
      'export const config = { ...{ failOn: "high" } };',
      'export const config = { failOn: "high", failOn: "low" };',
      'export const config = { ["fail" + "On"]: "high" };',
      'export const config = { maxFiles: 1_000 };',
      'export const config = { maxFiles: 0x10 };',
      "export const config = { failOn: getEnv() };",
      "globalThis.pwned = true; export const config = {};",
    ];
    for (const source of cases) {
      expect(() => extractStaticTsConfig(source), source).toThrowError(
        expect.objectContaining({ code: "E_CONFIG_UNSUPPORTED" }),
      );
    }
    expect((globalThis as Record<string, unknown>)["pwned"]).toBeUndefined();
  });

  it("types deeply-nested config as E_CONFIG_UNSUPPORTED, not a raw RangeError", () => {
    const deep = `export default ${"(".repeat(10_500)}{ failOn: "low" }${")".repeat(10_500)};`;
    expect(() => extractStaticTsConfig(deep)).toThrowError(
      expect.objectContaining({ code: "E_CONFIG_UNSUPPORTED" }),
    );
  });

  it("rejects __proto__ keys in TypeScript config", () => {
    expect(() =>
      extractStaticTsConfig('export const config = { "__proto__": { polluted: 1 } };'),
    ).toThrowError(expect.objectContaining({ code: "E_CONFIG_UNSUPPORTED" }));
  });
});

describe("precedence (flags > env > file > defaults)", () => {
  it("merges deterministically and fails fast on invalid env", () => {
    const merged = mergeCliConfig(
      { failOn: "low", changedOnly: true, maxFiles: 5 },
      { failOn: "critical", maxFiles: 9 },
      { CHANGEIMPACT_FAIL_ON: "medium" },
    );
    expect(merged.failOn).toBe("critical");
    expect(merged.changedOnly).toBe(true);
    expect(merged.scanInput.maxFiles).toBe(9);

    const envWins = mergeCliConfig({ failOn: "low" }, {}, {
      CHANGEIMPACT_FAIL_ON: "medium",
      CHANGEIMPACT_NO_NETWORK: "1",
    });
    expect(envWins.failOn).toBe("medium");
    expect(envWins.noNetwork).toBe(true);

    expect(() =>
      mergeCliConfig(undefined, {}, { CHANGEIMPACT_FAIL_ON: "severe" }),
    ).toThrowError(expect.objectContaining({ code: "E_CONFIG_INVALID" }));
  });

  it("rejects invalid flag patterns with E_USAGE", () => {
    expect(() =>
      mergeCliConfig(undefined, { include: ["!src/**"] }, {}),
    ).toThrowError(expect.objectContaining({ code: "E_USAGE" }));
    expect(() =>
      mergeCliConfig(undefined, { exclude: ["/abs/**"] }, {}),
    ).toThrowError(expect.objectContaining({ code: "E_USAGE" }));
  });
});
