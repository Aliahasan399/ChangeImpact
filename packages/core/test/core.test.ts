import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ChangeImpactError,
  dependencyEdgeId,
  errorMessage,
  fileId,
  isChangeImpactError,
  resolveScanConfig,
  symbolId,
  toPosixPath,
} from "@changeimpact/core";

describe("scan configuration", () => {
  it("provides stable defaults", () => {
    const config = resolveScanConfig();
    expect(config.maxFiles).toBe(20_000);
    expect(config.maxDirectories).toBe(50_000);
    expect(config.maxEntries).toBe(200_000);
    expect(config.maxFileBytes).toBe(2 * 1024 * 1024);
    expect(config.maxTotalBytes).toBe(500 * 1024 * 1024);
    expect(config.maxDepth).toBe(32);
    expect(config.exclude).toEqual([]);
  });

  it("accepts overrides", () => {
    const config = resolveScanConfig({
      maxFiles: 5,
      maxFileBytes: 100,
      exclude: ["**/*.snap"],
    });
    expect(config.maxFiles).toBe(5);
    expect(config.maxFileBytes).toBe(100);
    expect(config.exclude).toEqual(["**/*.snap"]);
  });

  it("rejects unknown fields and invalid limits", () => {
    expect(() => resolveScanConfig({ unknown: true })).toThrow();
    expect(() => resolveScanConfig({ maxFiles: 0 })).toThrow();
    expect(() => resolveScanConfig({ maxDepth: 1.5 })).toThrow();
  });
});

describe("path normalization", () => {
  it("does not rewrite literal backslashes on POSIX", () => {
    const expected = path.sep === "\\" ? "src/file.ts" : "src\\file.ts";
    expect(toPosixPath("src\\file.ts")).toBe(expected);
  });
});

describe("deterministic ids", () => {
  it("builds stable file, symbol, and edge ids", () => {
    expect(fileId("src/index.ts")).toBe("file:src/index.ts");
    const symbol = symbolId("src/index.ts", "Calculator.multiply", 42, "method");
    expect(symbol).toBe(
      "symbol:src/index.ts#Calculator.multiply@42:method",
    );
    expect(
      dependencyEdgeId("file:src/a.ts", "file:src/b.ts", "import", 10),
    ).toBe("edge:file:src/a.ts->file:src/b.ts:import:10");
    expect(
      dependencyEdgeId("file:src/a.ts", "symbol:src/b.ts#x@1:variable", "call", undefined),
    ).toBe("edge:file:src/a.ts->symbol:src/b.ts#x@1:variable:call:file");
  });
});

describe("typed errors", () => {
  it("carries a code and details", () => {
    const error = new ChangeImpactError("E_LIMIT_EXCEEDED", "too large", {
      maxFiles: 1,
    });
    expect(isChangeImpactError(error)).toBe(true);
    expect(error.code).toBe("E_LIMIT_EXCEEDED");
    expect(error.details).toEqual({ maxFiles: 1 });
  });

  it("rejects unrelated errors and normalizes messages", () => {
    expect(isChangeImpactError(new Error("nope"))).toBe(false);
    expect(errorMessage(new Error("message"))).toBe("message");
    expect(errorMessage("plain")).toBe("plain");
  });
});
