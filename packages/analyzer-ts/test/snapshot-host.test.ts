import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScanManifest, ScannedFile } from "@changeimpact/core";
import { scanRepository } from "@changeimpact/repo-intel";
import { createAllowlistHost } from "../src/host.js";
import { compilerPath } from "../src/paths.js";
import {
  createTempRepo,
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

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowJs: true,
  noEmit: true,
};

function emptyManifest(root: string): ScanManifest {
  return { root, files: [], gaps: [], scannerVersion: "test" };
}

function scannedOutsideFile(): ScannedFile {
  return {
    path: "../outside.ts",
    language: "typescript",
    role: "source",
    isTest: false,
    size: 22,
    contentHash: "test",
    content: "export const x = 1;\n",
  };
}

describe("manifest-derived analyzer host", () => {
  it("indexes only directories backed by manifest files", async () => {
    const inputRoot = await tempRepo({
      "src/index.ts": "export const a = 1;\n",
      "src/components/Button.tsx": "export const Button = 1;\n",
      "packages/core/src/index.ts": "export const core = 1;\n",
    });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);

    expect(host.getCurrentDirectory()).toBe(compilerPath(root));
    expect(host.directoryExists?.(root)).toBe(true);
    expect(host.directoryExists?.(path.join(root, "src"))).toBe(true);
    expect(host.directoryExists?.(path.join(root, "src", "components"))).toBe(true);
    expect(host.directoryExists?.(path.join(root, "packages", "core", "src"))).toBe(true);
    expect(host.getDirectories?.(path.join(root, "src"))).toContain("components");
    expect(host.getDirectories?.(path.join(root, "src", "index.ts"))).toEqual([]);
  });

  it("does not expose live directories or files absent from the manifest", async () => {
    const inputRoot = await tempRepo({
      "src/index.ts": "export const a = 1;\n",
      "extra/secret.ts": "export const secret = 1;\n",
    });
    const manifest = await scanRepository(inputRoot, { exclude: ["extra/**"] });
    const root = manifest.root;
    expect(manifest.files.map((file) => file.path)).not.toContain("extra/secret.ts");

    const { host, moduleHost } = createAllowlistHost(manifest, OPTIONS);
    expect(host.directoryExists?.(path.join(root, "extra"))).toBe(false);
    expect(host.getDirectories?.(root)).not.toContain("extra");
    expect(host.readDirectory?.(root, [".ts"])).toEqual([
      compilerPath(path.join(root, "src", "index.ts")),
    ]);

    const resolved = ts.resolveModuleName(
      "../extra/secret",
      path.join(root, "src", "index.ts"),
      OPTIONS,
      moduleHost,
    ).resolvedModule;
    expect(resolved).toBeUndefined();
  });

  it("keeps directory component boundaries distinct", async () => {
    const inputRoot = await tempRepo({
      "src/a/x.ts": "export const a = 1;\n",
      "src/ab/y.ts": "export const ab = 1;\n",
    });
    const manifest = await scanRepository(inputRoot, { exclude: ["src/ab/**"] });
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);

    expect(host.directoryExists?.(path.join(root, "src", "a"))).toBe(true);
    expect(host.directoryExists?.(path.join(root, "src", "ab"))).toBe(false);
    expect(host.getDirectories?.(path.join(root, "src"))).toEqual(["a"]);
  });

  it("handles an empty manifest deterministically", async () => {
    const inputRoot = await tempRepo({});
    const root = inputRoot;
    const { host } = createAllowlistHost(emptyManifest(root), OPTIONS);

    expect(host.directoryExists?.(root)).toBe(true);
    expect(host.getDirectories?.(root)).toEqual([]);
    expect(host.readDirectory?.(root)).toEqual([]);
  });

  it("sorts nested directory listings by code unit", async () => {
    const inputRoot = await tempRepo({
      "b/z.ts": "export const b = 1;\n",
      "a/z.ts": "export const a = 1;\n",
      "a/b/z.ts": "export const ab = 1;\n",
    });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);

    expect(host.getDirectories?.(root)).toEqual(["a", "b"]);
    expect(host.getDirectories?.(path.join(root, "a"))).toEqual(["b"]);
    expect(host.getDirectories?.(path.join(root, "a", "b"))).toEqual([]);
  });

  it("rejects manifest entries that escape the repository root before building a host", async () => {
    const inputRoot = await tempRepo({});
    const root = inputRoot;
    const manifest: ScanManifest = {
      root,
      files: [scannedOutsideFile()],
      gaps: [],
      scannerVersion: "test",
    };

    try {
      createAllowlistHost(manifest, OPTIONS);
      throw new Error("expected createAllowlistHost to reject the manifest");
    } catch (error) {
      expect(error).toMatchObject({ code: "E_PATH_ESCAPE" });
    }
  });

  it("keeps directory resolution fixed after the live tree changes", async () => {
    const inputRoot = await tempRepo({
      "src/index.ts": "export const a = 1;\n",
    });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host, moduleHost } = createAllowlistHost(manifest, OPTIONS);
    const rootChildrenBefore = host.getDirectories?.(root);
    const rootFilesBefore = host.readDirectory?.(root, [".ts"]);

    await mkdir(path.join(root, "added"), { recursive: true });
    await writeFile(path.join(root, "added", "new.ts"), "export const n = 1;\n");

    expect(host.directoryExists?.(path.join(root, "added"))).toBe(false);
    expect(host.getDirectories?.(root)).toEqual(rootChildrenBefore);
    expect(host.readDirectory?.(root, [".ts"])).toEqual(rootFilesBefore);
    expect(host.readDirectory?.(root, [".ts"])).not.toContain(
      compilerPath(path.join(root, "added", "new.ts")),
    );
    expect(
      ts.resolveModuleName(
        "../added/new",
        path.join(root, "src", "index.ts"),
        OPTIONS,
        moduleHost,
      ).resolvedModule,
    ).toBeUndefined();
  });

  it("does not consult live filesystem realpath for manifest-backed paths", async () => {
    const inputRoot = await tempRepo({ "src/index.ts": "export const a = 1;\n" });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host, moduleHost } = createAllowlistHost(manifest, OPTIONS);
    const manifestPath = path.join(root, "src", "index.ts");
    const spy = vi.spyOn(ts.sys, "realpath");

    try {
      expect(host.realpath?.(manifestPath)).toBe(compilerPath(manifestPath));
      expect(moduleHost.realpath?.(manifestPath)).toBe(compilerPath(manifestPath));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("still resolves TypeScript standard-library files", async () => {
    const inputRoot = await tempRepo({ "src/index.ts": "export const a = 1;\n" });
    const manifest = await scanRepository(inputRoot);
    const { host, moduleHost } = createAllowlistHost(manifest, OPTIONS);
    const libFile = ts.getDefaultLibFilePath(OPTIONS);

    expect(host.fileExists(libFile)).toBe(true);
    expect(host.directoryExists?.(path.dirname(libFile))).toBe(true);
    expect(host.getSourceFile(libFile, ts.ScriptTarget.ES2022)).toBeDefined();
    expect(host.realpath?.(libFile)).toBeTruthy();
    expect(host.readDirectory?.(path.dirname(libFile), [".d.ts"])).not.toEqual([]);
    expect(moduleHost.getDirectories?.(path.dirname(libFile))).toBeDefined();
  });

  it("rejects a repository root inside the TypeScript library directory", () => {
    const libDirectory = path.dirname(ts.getDefaultLibFilePath(OPTIONS));
    for (const root of [libDirectory, path.join(libDirectory, "locales")]) {
      try {
        createAllowlistHost(emptyManifest(root), OPTIONS);
        throw new Error("expected createAllowlistHost to reject the library root");
      } catch (error) {
        expect(error).toMatchObject({ code: "E_REPO_INVALID" });
      }
    }
  });

  it("keeps ordinary and nested library directories inside ordinary repositories usable", async () => {
    const libFile = ts.getDefaultLibFilePath(OPTIONS);
    const libDirectory = path.dirname(libFile);
    const parent = path.dirname(libDirectory);
    const { host, moduleHost } = createAllowlistHost(emptyManifest(parent), OPTIONS);

    expect(host.directoryExists?.(libDirectory)).toBe(true);
    expect(host.readDirectory?.(libDirectory, [".d.ts"])).not.toEqual([]);
    expect(host.getDirectories?.(libDirectory)).not.toEqual([]);
    expect(host.realpath?.(libFile)).toBeTruthy();
    expect(moduleHost.directoryExists?.(libDirectory)).toBe(true);
    expect(moduleHost.getDirectories?.(libDirectory)).toEqual(
      host.getDirectories?.(libDirectory),
    );
    expect(moduleHost.realpath?.(libFile)).toBeTruthy();
  });

  it("does not expose arbitrary external declaration files", async () => {
    const inputRoot = await tempRepo({ "src/index.ts": "export const a = 1;\n" });
    const outside = await tempRepo({ "types.d.ts": "export type Outside = true;\n" });
    const manifest = await scanRepository(inputRoot);
    const { host, isAllowed } = createAllowlistHost(manifest, OPTIONS);
    const outsideFile = path.join(outside, "types.d.ts");

    expect(host.fileExists(outsideFile)).toBe(false);
    expect(host.readFile(outsideFile)).toBeUndefined();
    expect(host.getSourceFile(outsideFile, ts.ScriptTarget.ES2022)).toBeUndefined();
    expect(isAllowed(outsideFile)).toBe(false);
  });

  it("returns undefined for source files absent from the manifest and library", async () => {
    const inputRoot = await tempRepo({ "src/index.ts": "export const a = 1;\n" });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);
    const missing = path.join(root, "src", "missing.ts");

    expect(host.fileExists(missing)).toBe(false);
    expect(host.readFile(missing)).toBeUndefined();
    expect(host.getSourceFile(missing, ts.ScriptTarget.ES2022)).toBeUndefined();
  });
});

describe("manifest-backed readDirectory", () => {
  const files = {
    "package.json": "{\"type\":\"module\"}\n",
    "root.ts": "export const root = 1;\n",
    "src/a.ts": "export const a = 1;\n",
    "src/case.TS": "export const caseFile = 1;\n",
    "src/d1/b.ts": "export const b = 1;\n",
    "src/d1/d2/c.ts": "export const c = 1;\n",
    "src/excluded/secret.ts": "export const secret = 1;\n",
  };

  function sorted(values: string[] | undefined): string[] {
    return [...(values ?? [])].sort();
  }

  function expected(root: string, relative: string): string {
    return compilerPath(path.join(root, ...relative.split("/")));
  }

  async function readFixture() {
    const inputRoot = await tempRepo(files);
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);
    expect(manifest.files.length).toBeGreaterThan(0);
    expect(host.getCurrentDirectory()).toBe(compilerPath(root));
    return { root, inputRoot, manifest, host };
  }

  it("uses the pinned TypeScript runtime matcher", () => {
    expect(
      typeof (ts as unknown as { matchFiles?: unknown }).matchFiles,
    ).toBe("function");
  });

  it("returns only manifest-backed files for the repository root and subdirectories", async () => {
    const { root, host } = await readFixture();
    const rootFiles = sorted(host.readDirectory?.(root, undefined));
    expect(rootFiles).toEqual(
      [
        expected(root, "package.json"),
        expected(root, "root.ts"),
        expected(root, "src/a.ts"),
        expected(root, "src/case.TS"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/d1/d2/c.ts"),
        expected(root, "src/excluded/secret.ts"),
      ].sort(),
    );

    const srcFiles = sorted(
      host.readDirectory?.(path.join(root, "src"), [".ts", ".TS"]),
    );
    expect(srcFiles).toEqual(
      [
        expected(root, "src/a.ts"),
        expected(root, "src/case.TS"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/d1/d2/c.ts"),
        expected(root, "src/excluded/secret.ts"),
      ].sort(),
    );
  });

  it("rejects ancestors, siblings, unrelated paths, and escaping dot segments", async () => {
    const { root, host } = await readFixture();
    expect(host.readDirectory?.(path.dirname(root), [".ts"])).toEqual([]);
    expect(host.readDirectory?.(`${root}-sibling`, [".ts"])).toEqual([]);
    expect(host.readDirectory?.(path.parse(root).root, [".ts"])).toEqual([]);
    expect(host.readDirectory?.(path.join(root, ".."), [".ts"])).toEqual([]);
    expect(host.readDirectory?.(path.join(root, "missing"), [".ts"])).toEqual([]);
  });

  it("uses the canonical manifest root and fails closed for an input alias", async () => {
    const { root, inputRoot, host } = await readFixture();
    expect(host.getCurrentDirectory()).toBe(compilerPath(root));
    expect(await realpath(inputRoot)).toBe(await realpath(root));

    if (compilerPath(inputRoot) !== compilerPath(root)) {
      expect(host.directoryExists?.(inputRoot)).toBe(false);
      expect(host.readDirectory?.(inputRoot, [".ts"])).toEqual([]);
    } else {
      expect(host.directoryExists?.(inputRoot)).toBe(true);
    }
  });

  it("matches file extensions exactly using TypeScript semantics", async () => {
    const { root, host } = await readFixture();
    expect(sorted(host.readDirectory?.(root, [".ts"]))).toEqual(
      [
        expected(root, "root.ts"),
        expected(root, "src/a.ts"),
        expected(root, "src/excluded/secret.ts"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/d1/d2/c.ts"),
      ].sort(),
    );
    expect(host.readDirectory?.(root, [".TS"])).toEqual([
      expected(root, "src/case.TS"),
    ]);
    expect(sorted(host.readDirectory?.(root, [".ts", ".TS"]))).toEqual(
      [
        expected(root, "root.ts"),
        expected(root, "src/a.ts"),
        expected(root, "src/case.TS"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/d1/d2/c.ts"),
        expected(root, "src/excluded/secret.ts"),
      ].sort(),
    );
  });

  it("applies include and exclude patterns rather than ignoring them", async () => {
    const { root, host } = await readFixture();
    expect(host.readDirectory?.(root, [".ts"], undefined, ["src/a.ts"])).toEqual([
      expected(root, "src/a.ts"),
    ]);
    expect(
      sorted(
        host.readDirectory?.(
          root,
          [".ts"],
          ["src/excluded/**"],
          ["src/**/*.ts"],
        ),
      ),
    ).toEqual(
      [
        expected(root, "src/a.ts"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/d1/d2/c.ts"),
      ].sort(),
    );
    expect(
      host.readDirectory?.(
        root,
        [".ts"],
        undefined,
        [`${compilerPath(path.join(path.dirname(root), "unrelated"))}/**/*.ts`],
      ),
    ).toEqual([]);
  });

  it("passes depth through to TypeScript matchFiles semantics", async () => {
    const { root, host } = await readFixture();
    const src = path.join(root, "src");
    const all = sorted(
      host.readDirectory?.(src, [".ts"], undefined, undefined, undefined),
    );
    const depthZero = sorted(
      host.readDirectory?.(src, [".ts"], undefined, undefined, 0),
    );
    expect(depthZero).toEqual(all); // TypeScript 6.0.3 matchFiles: 0 is unbounded.
    expect(sorted(host.readDirectory?.(src, [".ts"], undefined, undefined, 1))).toEqual([
      expected(root, "src/a.ts"),
    ]);
    expect(sorted(host.readDirectory?.(src, [".ts"], undefined, undefined, 2))).toEqual(
      [
        expected(root, "src/a.ts"),
        expected(root, "src/d1/b.ts"),
        expected(root, "src/excluded/secret.ts"),
      ].sort(),
    );
    expect(
      sorted(host.readDirectory?.(src, [".ts"], undefined, undefined, 3)),
    ).toEqual(all);
  });
});

describe.runIf(process.platform !== "win32")("POSIX backslash path normalization", () => {
  it("keeps ordinary and backslash-containing filenames consistent", async () => {
    const inputRoot = await tempRepo({
      "src/back\\slash.ts": "export const slash = 1;\n",
      "src/pkg/file.ts": "export const ordinary = 1;\n",
    });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host } = createAllowlistHost(manifest, OPTIONS);
    const slashFile = compilerPath(path.resolve(root, "src/back\\slash.ts"));

    expect(host.readDirectory?.(root, [".ts"])).toEqual(
      expect.arrayContaining([slashFile, compilerPath(path.join(root, "src", "pkg", "file.ts"))]),
    );
    expect(host.fileExists(slashFile)).toBe(true);
    expect(host.readFile(slashFile)).toContain("slash");
  });

  it("treats backslash directory components as the same compiler path", async () => {
    const inputRoot = await tempRepo({
      "src/index.ts": "import { value } from './pkg/file';\nexport const result = value;\n",
      "src\\pkg/file.ts": "export const value = 42;\n",
    });
    const manifest = await scanRepository(inputRoot);
    const root = manifest.root;
    const { host, moduleHost } = createAllowlistHost(manifest, OPTIONS);
    const backslashFile = compilerPath(path.resolve(root, "src\\pkg/file.ts"));

    expect(manifest.files.map((file) => file.path)).toContain("src\\pkg/file.ts");
    expect(host.readDirectory?.(root, [".ts"])).toEqual(
      expect.arrayContaining([
        compilerPath(path.join(root, "src", "index.ts")),
        compilerPath(path.join(root, "src", "pkg", "file.ts")),
      ]),
    );
    expect(host.fileExists(backslashFile)).toBe(true);
    expect(host.readFile(backslashFile)).toContain("value");

    const resolved = ts.resolveModuleName(
      "./pkg/file",
      compilerPath(path.join(root, "src", "index.ts")),
      OPTIONS,
      moduleHost,
    ).resolvedModule;
    expect(resolved?.resolvedFileName).toBe(backslashFile);
  });

  it("rejects canonical aliases created by backslash paths", async () => {
    const inputRoot = await tempRepo({
      "src\\pkg/file.ts": "export const alias = 1;\n",
      "src/pkg/file.ts": "export const ordinary = 1;\n",
    });
    const manifest = await scanRepository(inputRoot);

    try {
      createAllowlistHost(manifest, OPTIONS);
      throw new Error("expected createAllowlistHost to reject the manifest");
    } catch (error) {
      expect(error).toMatchObject({ code: "E_PATH_ESCAPE" });
    }
  });

  it("rejects dot segments after backslash normalization", () => {
    const manifest: ScanManifest = {
      root: path.resolve(path.join(process.cwd(), "audit-root")),
      files: [
        {
          path: "src\\..\\escape.ts",
          language: "typescript",
          role: "source",
          isTest: false,
          size: 1,
          contentHash: "h",
          content: "export const value = 1;\n",
        },
      ],
      gaps: [],
      scannerVersion: "test",
    };

    try {
      createAllowlistHost(manifest, OPTIONS);
      throw new Error("expected createAllowlistHost to reject the manifest");
    } catch (error) {
      expect(error).toMatchObject({ code: "E_PATH_ESCAPE" });
    }
  });
});

describe("manifest validation", () => {
  function invalidManifest(paths: string[]): ScanManifest {
    return {
      root: path.resolve(path.join(process.cwd(), "audit-root")),
      files: paths.map((pathName) => ({
        path: pathName,
        language: "typescript",
        role: "source",
        isTest: false,
        size: 1,
        contentHash: "h",
        content: "export const value = 1;\n",
      })),
      gaps: [],
      scannerVersion: "test",
    };
  }

  function expectInvalid(paths: string[]): void {
    try {
      createAllowlistHost(invalidManifest(paths), OPTIONS);
      throw new Error("expected createAllowlistHost to reject the manifest");
    } catch (error) {
      expect(error).toMatchObject({ code: "E_PATH_ESCAPE" });
    }
  }

  it("rejects malformed, escaping, and duplicate manifest paths before host creation", () => {
    const absolute = path.join(process.cwd(), "absolute.ts");
    const cases = [
      ["empty path", ""],
      ["dot path", "."],
      ["parent path", ".."],
      ["dot segment", "src/../escape.ts"],
      ["current-directory segment", "src/./file.ts"],
      ["absolute path", absolute],
      ["double slash", "src//file.ts"],
      ["trailing slash", "src/"],
      ["NUL byte", "src/a\0b.ts"],
    ];
    for (const [_name, value] of cases) {
      expectInvalid([value]);
    }
  });

  it("rejects duplicate paths after platform canonicalization", () => {
    expectInvalid(["src/a.ts", "src/a.ts"]);
  });

  it("rejects a manifest file used as a directory prefix", () => {
    expectInvalid(["src/a.ts", "src/a.ts/child.ts"]);
  });

  it.runIf(process.platform === "win32")(
    "rejects Windows absolute, UNC, backslash, and reserved paths",
    () => {
      for (const value of [
        "C:/absolute.ts",
        "C:relative.ts",
        "\\\\server\\share\\file.ts",
        "src\\file.ts",
        "CON.ts",
        "src/foo.",
        "src/a<b.ts",
        "SRC/A.ts",
      ]) {
        if (value === "SRC/A.ts") {
          // Second file makes this a canonical collision, tested below.
          continue;
        }
        expectInvalid([value]);
      }
      expectInvalid(["src/A.ts", "src/a.ts"]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps POSIX backslash filenames valid",
    () => {
      const manifest = invalidManifest(["src/back\\slash.ts"]);
      expect(() => createAllowlistHost(manifest, OPTIONS)).not.toThrow();
    },
  );
});
