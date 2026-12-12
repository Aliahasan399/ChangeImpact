import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rawPathFromBytes } from "@changeimpact/git-intel";
import { scanRepository, scanVirtualFiles, type VirtualFileInput } from "@changeimpact/repo-intel";

/**
 * M2-6 virtual scanning: shared policy with the filesystem scanner, RawPath
 * byte identity, ignore/filter semantics, caps and gaps — all in-memory.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
});

function vf(display: string, content: string | Buffer): VirtualFileInput {
  const bytes = Buffer.from(display, "utf8");
  return {
    rawPath: rawPathFromBytes(bytes, 8192),
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
  };
}

function vfBytes(pathBytes: Buffer, content: string | Buffer): VirtualFileInput {
  return {
    rawPath: rawPathFromBytes(pathBytes, 8192),
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
  };
}

describe("scanVirtualFiles", () => {
  it("scans a single TypeScript file into a manifest", () => {
    const manifest = scanVirtualFiles([vf("src/a.ts", "export const a = 1;\n")]);
    expect(manifest.root).toBe("/");
    expect(manifest.files).toHaveLength(1);
    expect(manifest.files[0]).toMatchObject({
      path: "src/a.ts",
      language: "typescript",
      role: "source",
      isTest: false,
      size: 20,
    });
    expect(manifest.files[0]?.content).toBe("export const a = 1;\n");
    expect(manifest.gaps).toEqual([]);
  });

  it("handles empty input", () => {
    const manifest = scanVirtualFiles([]);
    expect(manifest.files).toEqual([]);
    expect(manifest.gaps).toEqual([]);
  });

  it("classifies JS/TSX/JSX and test files", () => {
    const manifest = scanVirtualFiles([
      vf("a.js", "let a;\n"),
      vf("b.tsx", "export const b = 1;\n"),
      vf("c.jsx", "export const c = 1;\n"),
      vf("src/a.test.ts", "export const t = 1;\n"),
    ]);
    const byPath = new Map(manifest.files.map((f) => [f.path, f]));
    expect(byPath.get("a.js")?.language).toBe("javascript");
    expect(byPath.get("b.tsx")?.language).toBe("tsx");
    expect(byPath.get("c.jsx")?.language).toBe("jsx");
    expect(byPath.get("src/a.test.ts")).toMatchObject({ role: "test", isTest: true });
  });

  it("gaps binary and unsupported files like the filesystem scanner", () => {
    const manifest = scanVirtualFiles([
      vf("bin.ts", Buffer.from([0, 1, 2, 3])),
      vf("notes.md", "# hi\n"),
      vf("data.json", "{}\n"),
    ]);
    // .json at non-config paths is unsupported by classifyPath; bin.ts is binary.
    expect(manifest.files).toEqual([]);
    expect(manifest.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "binary-file", filePath: "bin.ts" }),
        expect.objectContaining({ code: "unsupported-file" }),
      ]),
    );
  });

  it("enforces per-file, total, and count caps", () => {
    const big = vf("big.ts", "x".repeat(100));
    const capped = scanVirtualFiles([big], { maxFileBytes: 10 });
    expect(capped.files).toEqual([]);
    expect(capped.gaps).toEqual([
      expect.objectContaining({ code: "file-too-large", filePath: "big.ts" }),
    ]);
    expect(() =>
      scanVirtualFiles([vf("a.ts", "123456"), vf("b.ts", "123456")], { maxTotalBytes: 10 }),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
    expect(() =>
      scanVirtualFiles([vf("a.ts", "1"), vf("b.ts", "2")], { maxFiles: 1 }),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
  });

  it("skips hard-ignored dirs/files and sensitive names silently", () => {
    const manifest = scanVirtualFiles([
      vf("node_modules/pkg/index.ts", "export {};\n"),
      vf(".env", "SECRET=1\n"),
      vf("src/ok.ts", "export const ok = 1;\n"),
    ]);
    expect(manifest.files.map((f) => f.path)).toEqual(["src/ok.ts"]);
    expect(manifest.gaps).toEqual([]);
  });

  it("applies .gitignore and .changeimpactignore from virtual entries, incl. negation", () => {
    const manifest = scanVirtualFiles([
      vf(".gitignore", "ignored.ts\n!important.ts\n"),
      vf(".changeimpactignore", "also-ignored/\n"),
      vf("ignored.ts", "export const a = 1;\n"),
      vf("important.ts", "export const b = 1;\n"),
      vf("also-ignored/c.ts", "export const c = 1;\n"),
      vf("keep.ts", "export const k = 1;\n"),
    ]);
    expect(manifest.files.map((f) => f.path)).toEqual(["important.ts", "keep.ts"]);
  });

  it("applies config exclude patterns against the decoded path", () => {
    const manifest = scanVirtualFiles(
      [vf("src/gen/a.ts", "export const a = 1;\n"), vf("src/keep.ts", "export const k = 1;\n")],
      { exclude: ["src/gen/**"] },
    );
    expect(manifest.files.map((f) => f.path)).toEqual(["src/keep.ts"]);
  });

  it("preserves invalid-UTF-8 and control-byte path identity via display", () => {
    const weird = Buffer.from([0x61, 0xe9, 0x09, 0x2e, 0x74, 0x73]); // a <0xe9> \t .ts (invalid UTF-8 + tab)
    const entry = vfBytes(weird, "export const w = 1;\n");
    const manifest = scanVirtualFiles([entry]);
    expect(manifest.files).toHaveLength(1);
    // Display escapes the invalid byte and tab injectively; rawBase64 on the
    // input RawPath round-trips the original bytes.
    expect(manifest.files[0]?.path).toBe(entry.rawPath.display);
    expect(Buffer.from(entry.rawPath.rawBase64, "base64").equals(weird)).toBe(true);
  });

  it("skips duplicate raw paths with a gap, rejects digest tampering and display collisions", () => {
    const dup = scanVirtualFiles([vf("a.ts", "export const a = 1;\n"), vf("a.ts", "export const a = 2;\n")]);
    expect(dup.files).toHaveLength(1);
    expect(dup.gaps).toEqual([
      expect.objectContaining({ code: "scan-error", filePath: "a.ts" }),
    ]);

    const tampered = vf("a.ts", "export const a = 1;\n");
    const badDigest = {
      rawPath: { ...tampered.rawPath, rawDigest: "0".repeat(64) },
      content: tampered.content,
    };
    expect(() => scanVirtualFiles([badDigest])).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );

    const first = vfBytes(Buffer.from("x.ts"), "export const x = 1;\n");
    const colliding = {
      rawPath: { ...vfBytes(Buffer.from("y.ts"), "export const y = 1;\n").rawPath, display: first.rawPath.display },
      content: Buffer.from("export const y = 1;\n"),
    };
    expect(() => scanVirtualFiles([first, colliding])).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
  });

  it("matches filesystem scanning for identical logical content", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-vscan-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, ".gitignore"), "ignored.ts\n");
    writeFileSync(path.join(dir, "keep.ts"), "export const k = 1;\n");
    writeFileSync(path.join(dir, "ignored.ts"), "export const i = 1;\n");
    writeFileSync(path.join(dir, "data.md"), "# data\n");
    const fsManifest = await scanRepository(dir, {});
    const virtualManifest = scanVirtualFiles([
      vf(".gitignore", "ignored.ts\n"),
      vf("keep.ts", "export const k = 1;\n"),
      vf("ignored.ts", "export const i = 1;\n"),
      vf("data.md", "# data\n"),
    ]);
    expect(virtualManifest.files).toEqual(fsManifest.files);
    expect(virtualManifest.gaps).toEqual(fsManifest.gaps);
  });

  it("handles declaredSize oversize sentinels without materializing content", () => {
    const manifest = scanVirtualFiles(
      [
        { rawPath: vf("big.ts", "").rawPath, content: new Uint8Array(0), declaredSize: 5000 },
        vf("ok.ts", "export const ok = 1;\n"),
      ],
      { maxFileBytes: 100 },
    );
    expect(manifest.files.map((f) => f.path)).toEqual(["ok.ts"]);
    expect(manifest.gaps).toEqual([
      expect.objectContaining({ code: "file-too-large", filePath: "big.ts" }),
    ]);
    // Ambiguous sentinel (declared size within cap but content shorter) fails.
    expect(() =>
      scanVirtualFiles(
        [{ rawPath: vf("a.ts", "").rawPath, content: new Uint8Array(0), declaredSize: 5 }],
        { maxFileBytes: 100 },
      ),
    ).toThrow(expect.objectContaining({ code: "E_USAGE" }));
    expect(() =>
      scanVirtualFiles(
        [{ rawPath: vf("a.ts", "123456").rawPath, content: Buffer.from("123456"), declaredSize: 3 }],
        { maxFileBytes: 100 },
      ),
    ).toThrow(expect.objectContaining({ code: "E_USAGE" }));
  });

  it("gaps unsafe decoded paths instead of throwing in the ignore matcher", () => {
    const manifest = scanVirtualFiles([
      vfBytes(Buffer.from("../escape.ts"), "export const e = 1;\n"),
      vfBytes(Buffer.from("/abs.ts"), "export const a = 1;\n"),
      vf("ok.ts", "export const ok = 1;\n"),
    ]);
    expect(manifest.files.map((f) => f.path)).toEqual(["ok.ts"]);
    expect(manifest.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "path-escape" }),
        expect.objectContaining({ code: "path-escape" }),
      ]),
    );
  });

  it("reports scan-depth-limit gaps with the display ancestor path", () => {
    const manifest = scanVirtualFiles(
      [vf("a/b/deep.ts", "export const d = 1;\n"), vf("top.ts", "export const t = 1;\n")],
      { maxDepth: 1 },
    );
    expect(manifest.files.map((f) => f.path)).toEqual(["top.ts"]);
    expect(manifest.gaps).toEqual([
      expect.objectContaining({ code: "scan-depth-limit", filePath: "a/b" }),
    ]);
  });

  it("is deterministic regardless of input order", () => {
    const inputs = [vf("b.ts", "export const b = 1;\n"), vf("a.ts", "export const a = 1;\n")];
    const forward = scanVirtualFiles(inputs);
    const reversed = scanVirtualFiles([...inputs].reverse());
    expect(reversed).toEqual(forward);
    expect(forward.files.map((f) => f.path)).toEqual(["a.ts", "b.ts"]);
  });
});
