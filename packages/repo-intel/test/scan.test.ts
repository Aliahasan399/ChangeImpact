import { symlink } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPathInside, scanRepository } from "@changeimpact/repo-intel";
import {
  createTempRepo,
  fixturePath,
  removeTempRepo,
} from "../../../test/helpers/repo.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(removeTempRepo));
});

async function tempRepo(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await createTempRepo(files);
  tempRoots.push(root);
  return root;
}

describe("scanRepository", () => {
  it("scans the basic fixture deterministically", async () => {
    const first = await scanRepository(fixturePath("basic"));
    const second = await scanRepository(fixturePath("basic"));

    expect(first.files.map((file) => file.path)).toEqual([
      "package.json",
      "src/format.ts",
      "src/index.test.ts",
      "src/index.ts",
      "src/math.ts",
      "tsconfig.json",
    ]);
    expect(first.files.find((file) => file.path === "src/index.test.ts")?.isTest).toBe(true);
    expect(first.files.find((file) => file.path === "tsconfig.json")?.role).toBe("config");
    expect(first.files.every((file) => /^[a-f0-9]{64}$/.test(file.contentHash))).toBe(true);
    expect(first.gaps).toEqual([]);

    expect(second.files.map((file) => file.path)).toEqual(
      first.files.map((file) => file.path),
    );
    expect(second.files.map((file) => file.contentHash)).toEqual(
      first.files.map((file) => file.contentHash),
    );
  });

  it("applies hard ignores, gitignore, changeimpactignore, and security exclusions", async () => {
    const root = await tempRepo({
      ".gitignore": "src/ignored.ts\n",
      ".changeimpactignore": "secret.ts\n",
      ".env": "TOKEN=super-secret\n",
      "node_modules/dep.ts": "export const dep = 1;\n",
      "dist/out.ts": "export const out = 1;\n",
      "README.md": "# readme\n",
      "src/keep.ts": "export const keep = 1;\n",
      "src/ignored.ts": "export const ignored = 1;\n",
      "secret.ts": "export const secret = 1;\n",
    });

    const manifest = await scanRepository(root);
    const paths = manifest.files.map((file) => file.path);
    expect(paths).toContain("src/keep.ts");
    expect(paths).not.toContain("src/ignored.ts");
    expect(paths).not.toContain("secret.ts");
    expect(paths).not.toContain(".env");
    expect(paths.some((file) => file.startsWith("node_modules/"))).toBe(false);
    expect(paths.some((file) => file.startsWith("dist/"))).toBe(false);
    expect(manifest.gaps.some((gap) => gap.code === "unsupported-file")).toBe(true);
  });

  it("caps ignore files and reports an explicit gap", async () => {
    const root = await tempRepo({
      ".gitignore": `${"ignored\n".repeat(100)}`,
      "keep.ts": "export const keep = 1;\n",
    });
    const manifest = await scanRepository(root, { maxFileBytes: 64 });
    expect(manifest.files.map((file) => file.path)).toEqual(["keep.ts"]);
    expect(manifest.gaps).toContainEqual(
      expect.objectContaining({
        code: "file-too-large",
        filePath: ".gitignore",
      }),
    );
  });

  it("reports oversized files instead of reading them into the graph", async () => {
    const root = await tempRepo({
      "large.ts": `export const value = 1;\n${"// padding\n".repeat(200)}`,
    });
    const manifest = await scanRepository(root, { maxFileBytes: 64 });
    expect(manifest.files).toEqual([]);
    expect(manifest.gaps).toContainEqual(
      expect.objectContaining({ code: "file-too-large", filePath: "large.ts" }),
    );
  });

  it("reports binary files", async () => {
    const root = await tempRepo({
      "binary.ts": new Uint8Array([0, 1, 2, 3]),
    });
    const manifest = await scanRepository(root);
    expect(manifest.files).toEqual([]);
    expect(manifest.gaps).toContainEqual(
      expect.objectContaining({ code: "binary-file", filePath: "binary.ts" }),
    );
  });

  it("fails hard when the file limit is exceeded", async () => {
    const root = await tempRepo({
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
      "c.ts": "export const c = 1;\n",
    });
    await expect(
      scanRepository(root, { maxFiles: 2 }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("caps the number of reported gaps", async () => {
    const root = await tempRepo({
      "a.md": "# a\n",
      "b.txt": "b\n",
    });
    const manifest = await scanRepository(root, { maxGaps: 1 });
    expect(manifest.gaps.some((gap) => gap.code === "gap-limit")).toBe(true);
  });

  it("fails hard when the visited-entry limit is exceeded", async () => {
    const root = await tempRepo({
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
    });
    await expect(
      scanRepository(root, { maxEntries: 1 }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("fails hard when the directory limit is exceeded", async () => {
    const root = await tempRepo({
      "a/b/c.ts": "export const value = 1;\n",
    });
    await expect(
      scanRepository(root, { maxDirectories: 1 }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("fails hard when the total byte limit is exceeded", async () => {
    const root = await tempRepo({
      "a.ts": "export const a = 1;\n",
      "b.ts": "export const b = 1;\n",
    });
    await expect(
      scanRepository(root, { maxTotalBytes: 20 }),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("skips a Windows junction or directory symlink outside the root", async (ctx) => {
    const root = await tempRepo({ "src/keep.ts": "export const keep = 1;\n" });
    const outside = await tempRepo({ "outside.ts": "export const outside = 1;\n" });
    const link = path.join(root, "linked");

    try {
      await symlink(
        outside,
        link,
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      ctx.skip();
      return;
    }

    const manifest = await scanRepository(root);
    expect(manifest.files.map((file) => file.path)).toEqual(["src/keep.ts"]);
    expect(
      manifest.gaps.some(
        (gap) => gap.code === "symlink-skipped" && gap.filePath === "linked",
      ),
    ).toBe(true);
  });

  it("handles spaces, Unicode, and leading-dash filenames", async () => {
    const root = await tempRepo({
      "src/with space.ts": "export const spaced = 1;\n",
      "src/ünicode.ts": "export const unicode = 1;\n",
      "src/-leading.ts": "export const leading = 1;\n",
    });
    const manifest = await scanRepository(root);
    expect(manifest.files.map((file) => file.path)).toEqual([
      "src/-leading.ts",
      "src/with space.ts",
      "src/ünicode.ts",
    ]);
  });

  it("applies Windows case folding to hard-ignored names only on Windows", async () => {
    const root = await tempRepo({
      "NODE_MODULES/dep.ts": "export const dep = 1;\n",
      "src/keep.ts": "export const keep = 1;\n",
    });
    const manifest = await scanRepository(root);
    const paths = manifest.files.map((file) => file.path);

    if (process.platform === "win32") {
      expect(paths).toEqual(["src/keep.ts"]);
    } else {
      expect(paths).toContain("NODE_MODULES/dep.ts");
    }
  });

  it("does not follow symlinked .gitignore or .changeimpactignore", async (ctx) => {
    const root = await tempRepo({
      "src/keep.ts": "export const keep = 1;\n",
    });
    const outside = await tempRepo({
      "ignore.txt": "src/keep.ts\n",
    });
    const ignoreFiles = [".gitignore", ".changeimpactignore"];

    for (const ignoreFile of ignoreFiles) {
      try {
        await symlink(
          path.join(outside, "ignore.txt"),
          path.join(root, ignoreFile),
          "file",
        );
      } catch {
        ctx.skip();
        return;
      }
    }

    const manifest = await scanRepository(root);
    expect(manifest.files.map((file) => file.path)).toEqual(["src/keep.ts"]);
    for (const ignoreFile of ignoreFiles) {
      expect(
        manifest.gaps.some(
          (gap) =>
            gap.code === "symlink-skipped" && gap.filePath === ignoreFile,
        ),
      ).toBe(true);
    }
  });

  it("stops descending past the configured directory depth", async () => {
    const root = await tempRepo({
      "a/b/c/deep.ts": "export const deep = 1;\n",
    });
    const manifest = await scanRepository(root, { maxDepth: 1 });
    expect(manifest.files).toEqual([]);
    expect(
      manifest.gaps.some(
        (gap) => gap.code === "scan-depth-limit" && gap.filePath === "a/b",
      ),
    ).toBe(true);
  });

  it("protects path containment", () => {
    const root =
      process.platform === "win32" ? "C:\\repo" : "/repo";
    const inside = path.join(root, "src", "a.ts");
    const outside =
      process.platform === "win32" ? "C:\\other\\a.ts" : "/other/a.ts";
    const sibling = path.join(
      process.platform === "win32" ? "C:\\" : "/",
      "repo-other",
      "a.ts",
    );

    expect(isPathInside(root, inside)).toBe(true);
    expect(isPathInside(root, outside)).toBe(false);
    expect(isPathInside(root, sibling)).toBe(false);
  });
});
