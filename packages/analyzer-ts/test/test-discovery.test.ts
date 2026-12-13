import { describe, expect, it } from "vitest";
import { detectTestFiles } from "@changeimpact/analyzer-ts";
import type { ScanManifest, ScannedFile } from "@changeimpact/core";

/**
 * P4-1 framework-evidence detection (ADR-031 §1): framework import +
 * declaration call through the binding; path conventions; false-positive
 * controls (bare `test`/`describe` identifiers are never framework proof).
 */

function manifest(files: Record<string, string>): ScanManifest {
  const scanned: ScannedFile[] = Object.entries(files).map(([path, content]) => ({
    path,
    language: "typescript",
    role: "source",
    isTest: false,
    size: content.length,
    contentHash: "0".repeat(64),
    content,
  }));
  return { root: "/", files: scanned, gaps: [], scannerVersion: "0.1.0" };
}

describe("detectTestFiles", () => {
  it("detects vitest imports with test/describe/it calls and names", () => {
    const result = detectTestFiles(
      manifest({
        "src/a.test.ts":
          "import { describe, it, expect } from \"vitest\";\n" +
          "describe(\"suite a\", () => {\n  it(\"works\", () => {});\n});\n",
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      path: "src/a.test.ts",
      framework: "vitest",
      declarations: ["suite a", "works"],
      detectionReasons: ["path:test-suffix", "import:vitest+call:describe", "import:vitest+call:it"],
    });
  });

  it("detects jest/@jest/globals, mocha, node:test, and playwright", () => {
    const result = detectTestFiles(
      manifest({
        "a.test.ts": "import { test } from \"@jest/globals\";\ntest(\"j\", () => {});\n",
        "b.spec.ts": "import { describe } from \"mocha\";\ndescribe(\"m\", () => {});\ntest(\"global mocha test\", () => {});\n",
        "c.test.ts": "import { test, describe } from \"node:test\";\ndescribe(\"n\", () => { test(\"t\", () => {}); });\n",
        "d.test.ts": "import test from \"@playwright/test\";\ntest(\"p\", async () => {});\n",
        "e.test.ts": "import * as playwright from \"playwright/test\";\nplaywright.test(\"ns\", async () => {});\n",
      }),
    );
    const byPath = new Map(result.map((r) => [r.path, r]));
    expect(byPath.get("a.test.ts")?.framework).toBe("jest");
    expect(byPath.get("b.spec.ts")?.framework).toBe("mocha");
    expect(byPath.get("c.test.ts")?.framework).toBe("node-test");
    expect(byPath.get("d.test.ts")?.framework).toBe("playwright");
    expect(byPath.get("e.test.ts")?.framework).toBe("playwright");
    expect(byPath.get("e.test.ts")?.detectionReasons).toContain("import:playwright/test+call:test");
  });

  it("resolves aliased framework bindings", () => {
    const result = detectTestFiles(
      manifest({
        "src/a.test.ts":
          "import { test as myTest } from \"vitest\";\nmyTest(\"aliased\", () => {});\n",
      }),
    );
    expect(result[0]?.framework).toBe("vitest");
    expect(result[0]?.detectionReasons).toContain("import:vitest+call:test");
  });

  it("never treats bare test/describe identifiers as framework evidence", () => {
    const result = detectTestFiles(
      manifest({
        "src/utils.ts":
          "export function test(value: number): boolean {\n  return value > 0;\n}\n" +
          "export function describe(): void {}\n",
        "src/helper.ts":
          "import { test } from \"./test-helper.js\";\ntest(\"not a framework\", () => {});\n",
        "src/no-call.ts":
          "import { describe } from \"vitest\";\nexport const d = describe;\n",
      }),
    );
    expect(result).toEqual([]);
  });

  it("qualifies path-convention files with unknown framework", () => {
    const result = detectTestFiles(
      manifest({
        "src/__tests__/thing.ts": "export const x = 1;\n",
        "tests/unit/widget.ts": "export const y = 2;\n",
        "src/plain.ts": "export const z = 3;\n",
      }),
    );
    expect(result.map((r) => [r.path, r.framework])).toEqual([
      ["src/__tests__/thing.ts", "unknown"],
      ["tests/unit/widget.ts", "unknown"],
    ]);
    expect(result[0]?.detectionReasons).toContain("path:__tests__");
    expect(result[1]?.detectionReasons).toContain("path:test-directory");
  });

  it("qualifies framework-evidenced files outside test paths", () => {
    const result = detectTestFiles(
      manifest({
        "checks/smoke.ts":
          "import { test } from \"vitest\";\ntest(\"smoke\", () => {});\n",
      }),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ path: "checks/smoke.ts", framework: "vitest" });
    expect(result[0]?.detectionReasons).not.toContain("path:test-suffix");
  });

  it("detects modifier chains, each-call forms, and tagged templates", () => {
    const result = detectTestFiles(
      manifest({
        "a.test.ts":
          "import { test, describe } from \"vitest\";\n" +
          "test.only(\"only case\", () => {});\n" +
          "test.skip(\"skipped\", () => {});\n" +
          "describe.parallel(\"par\", () => {});\n",
        "b.test.ts":
          "import { test } from \"vitest\";\n" +
          "test.each([[1], [2]])(\"each case\", () => {});\n" +
          "test.each`tagged case`;\n",
        "c.test.ts":
          "import { it } from \"jest\";\n" +
          "it.concurrent(\"conc\", () => {});\n",
      }),
    );
    const byPath = new Map(result.map((r) => [r.path, r]));
    expect(byPath.get("a.test.ts")?.framework).toBe("vitest");
    expect(byPath.get("a.test.ts")?.declarations).toEqual(["only case", "skipped", "par"]);
    expect(byPath.get("b.test.ts")?.declarations).toEqual(["each case", "tagged case"]);
    expect(byPath.get("c.test.ts")?.detectionReasons).toContain("import:jest+call:it");
  });

  it("detects CJS require bindings (destructured, direct, and member)", () => {
    const result = detectTestFiles(
      manifest({
        "a.cjs":
          "const { test, describe } = require(\"node:test\");\n" +
          "describe(\"suite\", () => { test(\"case\", () => {}); });\n",
        "b.cjs":
          "const { describe } = require(\"mocha\");\n" +
          "describe(\"mocha suite\", () => {});\n",
        "c.cjs":
          "const { test } = require(\"@playwright/test\");\n" +
          "test(\"pw\", async () => {});\n",
        "d.cjs":
          "const describe = require(\"mocha\").describe;\n" +
          "describe(\"member suite\", () => {});\n",
      }),
    );
    const byPath = new Map(result.map((r) => [r.path, r]));
    expect(byPath.get("a.cjs")?.framework).toBe("node-test");
    expect(byPath.get("b.cjs")?.framework).toBe("mocha");
    expect(byPath.get("c.cjs")?.framework).toBe("playwright");
    expect(byPath.get("d.cjs")?.framework).toBe("mocha");
  });

  it("matches scanner case-insensitive test directories", () => {
    const result = detectTestFiles(
      manifest({
        "src/Tests/Widget.ts": "export const w = 1;\n",
        "src/__TESTS__/thing.ts": "export const t = 1;\n",
      }),
    );
    expect(result.map((r) => r.path)).toEqual(["src/Tests/Widget.ts", "src/__TESTS__/thing.ts"]);
  });

  it("is deterministic and sorted by path", () => {
    const files = {
      "z.test.ts": "import { it } from \"jest\";\nit(\"z\", () => {});\n",
      "a.test.ts": "import { it } from \"jest\";\nit(\"a\", () => {});\n",
    };
    const first = detectTestFiles(manifest(files));
    const second = detectTestFiles(manifest(files));
    expect(first).toEqual(second);
    expect(first.map((r) => r.path)).toEqual(["a.test.ts", "z.test.ts"]);
  });
});
