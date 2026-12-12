import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeManifest } from "@changeimpact/analyzer-ts";
import { scanRepository } from "@changeimpact/repo-intel";
import {
  createTempRepo,
  fixturePath,
  removeTempRepo,
} from "../../../test/helpers/repo.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(removeTempRepo));
});

async function tempRepo(files: Record<string, string>): Promise<string> {
  const root = await createTempRepo(files);
  tempRoots.push(root);
  return root;
}

function edgeExists(
  edges: Awaited<ReturnType<typeof analyzeManifest>>["edges"],
  fromId: string,
  toId: string,
  kind: string,
): boolean {
  return edges.some(
    (edge) => edge.fromId === fromId && edge.toId === toId && edge.kind === kind,
  );
}

describe("analyzeManifest — basic fixture", () => {
  it("extracts files, symbols, imports, aliases, and test metadata", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const artifacts = await analyzeManifest(manifest);

    expect(artifacts.files).toHaveLength(4);
    expect(artifacts.files.map((file) => file.path)).toEqual([
      "src/format.ts",
      "src/index.test.ts",
      "src/index.ts",
      "src/math.ts",
    ]);
    expect(artifacts.files.find((file) => file.path === "src/index.ts")?.packageName).toBe(
      "fixture-basic",
    );
    expect(artifacts.files.find((file) => file.path === "src/index.test.ts")?.isTest).toBe(
      true,
    );

    const names = artifacts.symbols.map((symbol) => symbol.qualifiedName);
    expect(names).toEqual(
      expect.arrayContaining([
        "Calculator",
        "Calculator.multiply",
        "Mode",
        "Pair",
        "Point",
        "Point.x",
        "Point.y",
        "VERSION",
        "add",
        "format",
        "run",
      ]),
    );
    expect(
      artifacts.symbols.find((symbol) => symbol.qualifiedName === "Calculator")
        ?.defaultExport,
    ).toBe(true);
    expect(
      artifacts.symbols.find((symbol) => symbol.qualifiedName === "run")?.exported,
    ).toBe(true);

    expect(
      edgeExists(
        artifacts.edges,
        "file:src/index.ts",
        "file:src/format.ts",
        "import",
      ),
    ).toBe(true);
    expect(
      edgeExists(
        artifacts.edges,
        "file:src/index.ts",
        "file:src/math.ts",
        "import",
      ),
    ).toBe(true);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId.startsWith("symbol:src/index.ts#run@") &&
          edge.toId.startsWith("symbol:src/format.ts#format@") &&
          edge.kind === "call",
      ),
    ).toBe(true);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId.startsWith("symbol:src/index.ts#calculator@") &&
          edge.toId.startsWith("symbol:src/math.ts#Calculator@") &&
          edge.kind === "call",
      ),
    ).toBe(true);

    expect(artifacts.stats.externalImports).toBe(1);
    expect(artifacts.stats.unresolvedImports).toBe(0);
    expect(artifacts.gaps).toEqual([]);
  });
});

describe("analyzeManifest — workspace and aliases", () => {
  it("resolves workspace aliases, re-exports, and type imports", async () => {
    const manifest = await scanRepository(fixturePath("workspace"));
    const artifacts = await analyzeManifest(manifest);

    expect(artifacts.files).toHaveLength(3);
    expect(
      artifacts.files.find((file) => file.path === "packages/app/src/main.ts")
        ?.packageName,
    ).toBe("@fixture/app");
    expect(
      artifacts.files.find((file) => file.path === "packages/lib/src/index.ts")
        ?.packageName,
    ).toBe("@fixture/lib");

    expect(
      edgeExists(
        artifacts.edges,
        "file:packages/app/src/main.ts",
        "file:packages/lib/src/index.ts",
        "import",
      ),
    ).toBe(true);
    expect(
      edgeExists(
        artifacts.edges,
        "file:packages/lib/src/index.ts",
        "file:packages/lib/src/helper.ts",
        "re-export",
      ),
    ).toBe(true);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId.startsWith("symbol:packages/app/src/main.ts#main@") &&
          edge.toId.startsWith("symbol:packages/lib/src/index.ts#LibShape@") &&
          edge.kind === "type-reference",
      ),
    ).toBe(true);
    expect(artifacts.gaps).toEqual([]);
  });
});

describe("analyzeManifest — gaps and unsupported references", () => {
  it("records dynamic, unresolved, parse, and external relationships", async () => {
    const root = await tempRepo({
      "main.ts": [
        'import { value } from "./value.js";',
        'import { useState } from "react";',
        'import { missing } from "./missing.js";',
        "const dynamicName = './value.js';",
        "export async function load() {",
        '  const module = await import("./value.js");',
        "  return module.value;",
        "}",
        "export function computed() {",
        "  return import(dynamicName);",
        "}",
        "export function legacy() {",
        '  return require("./value.js");',
        "}",
        "export const external = useState;",
        "export { missing, value };",
      ].join("\n"),
      "value.ts":
        "export const value = 1;\nexport function other(): number { return 2; }\n",
      "bad.ts": "export const = ;\n",
    });

    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId === "file:main.ts" &&
          edge.toId === "file:value.ts" &&
          edge.kind === "dynamic-import" &&
          edge.certainty === "probable",
      ),
    ).toBe(true);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId === "file:main.ts" &&
          edge.toId === "file:value.ts" &&
          edge.kind === "require" &&
          edge.certainty === "probable",
      ),
    ).toBe(true);
    expect(artifacts.gaps.some((gap) => gap.code === "dynamic-specifier")).toBe(true);
    expect(artifacts.gaps.some((gap) => gap.code === "unresolved-module")).toBe(true);
    expect(artifacts.gaps.some((gap) => gap.code === "parse-error")).toBe(true);
    expect(artifacts.stats.externalImports).toBeGreaterThanOrEqual(1);
  });

  it("analyzes the scanned snapshot even if the file changes on disk", async () => {
    const root = await tempRepo({
      "value.ts": "export function original(): number { return 1; }\n",
    });
    const manifest = await scanRepository(root);
    await writeFile(
      path.join(root, "value.ts"),
      "export function changed(): number { return 2; }\n",
    );

    const artifacts = await analyzeManifest(manifest);
    expect(artifacts.symbols.map((symbol) => symbol.name)).toContain("original");
    expect(artifacts.symbols.map((symbol) => symbol.name)).not.toContain("changed");
    expect(artifacts.files[0]?.contentHash).toBe(manifest.files[0]?.contentHash);
  });

  it("scans and analyzes 1,000 source files within the Phase 1 smoke budget", { timeout: 120_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 1_000; index += 1) {
      files[`src/file-${String(index).padStart(4, "0")}.ts`] =
        `export const value${index} = ${index};\n`;
    }
    const root = await tempRepo(files);
    const started = Date.now();
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);
    const elapsed = Date.now() - started;

    expect(manifest.files).toHaveLength(1_000);
    expect(artifacts.files).toHaveLength(1_000);
    expect(artifacts.gaps).toEqual([]);
    expect(elapsed).toBeLessThan(30_000);
  });

  it("keeps the scanned snapshot when a file is deleted after scanning", async () => {
    const root = await tempRepo({
      "value.ts": "export function original(): number { return 1; }\n",
    });
    const manifest = await scanRepository(root);
    await rm(path.join(root, "value.ts"));

    const artifacts = await analyzeManifest(manifest);
    expect(artifacts.files).toHaveLength(1);
    expect(artifacts.symbols.map((symbol) => symbol.name)).toContain("original");
  });

  it("rejects a manifest path that escapes the repository root", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const first = manifest.files[0];
    expect(first).toBeDefined();
    await expect(
      analyzeManifest({
        ...manifest,
        files: [{ ...first!, path: "../outside.ts" }],
      }),
    ).rejects.toMatchObject({ code: "E_PATH_ESCAPE" });
  });

  it("loads tsconfig inheritance from inside the manifest", async () => {
    const root = await tempRepo({
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: false,
          noEmit: true,
          allowJs: true,
          skipLibCheck: true,
          paths: { "@/*": ["./src/*"] },
        },
      }),
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
      "src/format.ts": "export function format(): string { return 'ok'; }\n",
      "src/main.ts":
        'import { format } from "@/format.js";\nexport const value = format();\n',
    });
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(
      artifacts.gaps.some((gap) => gap.code === "project-load-error"),
    ).toBe(false);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId === "file:src/main.ts" &&
          edge.toId === "file:src/format.ts" &&
          edge.kind === "import" &&
          edge.certainty === "confirmed",
      ),
    ).toBe(true);
  });

  it("does not load tsconfig inheritance from outside the manifest", async () => {
    const root = await tempRepo({
      "main.ts": "export const value = 1;\n",
    });
    const outside = await tempRepo({
      "base.json":
        '{"compilerOptions":{"paths":{"@outside/*":["./src/*"]}}}\n',
    });
    const extendsPath = path
      .relative(root, path.join(outside, "base.json"))
      .replaceAll("\\", "/");
    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ extends: extendsPath }),
    );
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(
      artifacts.gaps.some((gap) => gap.code === "project-load-error"),
    ).toBe(true);
    expect(artifacts.files.map((file) => file.path)).toEqual(["main.ts"]);
  });

  it("preserves POSIX filenames containing literal backslashes", async (ctx) => {
    if (process.platform === "win32") {
      ctx.skip();
      return;
    }
    const root = await tempRepo({
      "src/back\\slash.ts": "export const value = 1;\n",
    });
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(manifest.files.map((file) => file.path)).toEqual([
      "src/back\\slash.ts",
    ]);
    expect(artifacts.files.map((file) => file.path)).toEqual([
      "src/back\\slash.ts",
    ]);
    expect(
      artifacts.gaps.some((gap) => gap.code === "project-load-error"),
    ).toBe(false);
    expect(artifacts.symbols.map((symbol) => symbol.name)).toContain("value");
  });

  it("keeps case-sensitive tsconfig config keys on POSIX", async (ctx) => {
    if (process.platform === "win32") {
      ctx.skip();
      return;
    }
    const compilerOptions = {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: false,
      noEmit: true,
      allowJs: true,
      skipLibCheck: true,
    };
    const root = await tempRepo({
      "tsconfig.json": JSON.stringify({ extends: "./tsconfig.BASE.json" }),
      "tsconfig.BASE.json": JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          paths: { "@UPPER/*": ["./src/*"] },
        },
      }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          paths: { "@LOWER/*": ["./src/*"] },
        },
      }),
      "src/format.ts": "export function format(): string { return 'ok'; }\n",
      "src/main.ts":
        'import { format } from "@UPPER/format.js";\nexport const value = format();\n',
    });
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(
      artifacts.gaps.some((gap) => gap.code === "project-load-error"),
    ).toBe(false);
    expect(
      artifacts.edges.some(
        (edge) =>
          edge.fromId === "file:src/main.ts" &&
          edge.toId === "file:src/format.ts" &&
          edge.kind === "import" &&
          edge.certainty === "confirmed",
      ),
    ).toBe(true);
  });

  it("reports invalid tsconfig and package.json safely", async () => {
    const root = await tempRepo({
      "tsconfig.json": "{ this is not json",
      "package.json": "{ this is not json",
      "main.ts": "export const value = 1;\n",
    });
    const manifest = await scanRepository(root);
    const artifacts = await analyzeManifest(manifest);

    expect(
      artifacts.gaps.some((gap) => gap.code === "project-load-error"),
    ).toBe(true);
    expect(
      artifacts.gaps.some((gap) => gap.code === "package-json-error"),
    ).toBe(true);
    expect(artifacts.files.map((file) => file.path)).toEqual(["main.ts"]);
  });

  it("reports symbol and edge budget gaps", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const symbolsOnly = await analyzeManifest(manifest, { maxSymbols: 1 });
    expect(symbolsOnly.symbols).toHaveLength(1);
    expect(symbolsOnly.gaps.some((gap) => gap.code === "symbol-limit")).toBe(true);

    const edgesOnly = await analyzeManifest(manifest, { maxEdges: 1 });
    expect(edgesOnly.edges).toHaveLength(1);
    expect(edgesOnly.gaps.some((gap) => gap.code === "edge-limit")).toBe(true);

    const identifiersOnly = await analyzeManifest(manifest, {
      maxIdentifiersPerFile: 1,
    });
    expect(
      identifiersOnly.gaps.some(
        (gap) => gap.code === "reference-analysis-truncated",
      ),
    ).toBe(true);
  });

  it("does not analyze files excluded from the manifest", async () => {
    const root = await tempRepo({
      "src/main.ts": 'import { secret } from "./excluded.js";\nexport const result = secret;\n',
      "src/excluded.ts": "export const secret = 41 + 1;\n",
    });

    const manifest = await scanRepository(root, {
      exclude: ["src/excluded.ts"],
    });
    const artifacts = await analyzeManifest(manifest);

    expect(manifest.files.map((file) => file.path)).toEqual(["src/main.ts"]);
    expect(artifacts.files.map((file) => file.path)).toEqual(["src/main.ts"]);
    expect(artifacts.symbols.some((symbol) => symbol.name === "secret")).toBe(false);
    expect(artifacts.gaps.some((gap) => gap.code === "unresolved-module")).toBe(true);
  });
});
