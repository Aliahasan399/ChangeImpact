import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeManifest } from "@changeimpact/analyzer-ts";
import { runChangeAnalysis } from "@changeimpact/engine";
import { scanRepository } from "@changeimpact/repo-intel";

/**
 * M2-6 engine virtual analysis (ADR-023/027): commit snapshots are scanned
 * in-memory (`scanVirtualFiles`), analyzed on both sides, and mapped to
 * changed symbols (M2-4) through the public `runChangeAnalysis` API against
 * real temporary Git repositories.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.trim();
}

function initRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-virt-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  return dir;
}

function commitAll(dir: string, message: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

const ADD_FN =
  "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

function repoWithAdd(): { dir: string; base: string } {
  const dir = initRepo();
  writeFileSync(path.join(dir, "math.ts"), ADD_FN);
  const base = commitAll(dir, "base");
  return { dir, base };
}

const direct = (dir: string, base: string, extra: object = {}) =>
  runChangeAnalysis({ root: dir, base, head: "HEAD", comparison: "direct", ...extra });

describe("virtual base/head analysis (M2-6)", () => {
  it("reports a signature change as a confirmed symbol change", async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "export function add(a: number, b: number, c: number): number {\n  return a + b;\n}\n",
    );
    commitAll(dir, "signature");
    const result = await direct(dir, base);
    const change = result.symbolChanges.find((s) => s.kind === "signature-changed");
    // Signature differs but body hash is equal, so the pairing basis is body-hash.
    expect(change).toMatchObject({
      certainty: "confirmed",
      confidenceBasis: "body-hash",
    });
    expect(result.baseArtifacts.symbols.some((s) => s.name === "add")).toBe(true);
    expect(result.headArtifacts.symbols.some((s) => s.name === "add")).toBe(true);
    expect(result.headManifest.files.map((f) => f.path)).toContain("math.ts");
    // Virtual manifests are re-anchored at the repository root for analysis.
    expect(result.baseManifest.root).toBe(realpathSync(dir));
  });

  it("reports a body change and a comment-only change distinctly", { timeout: 120_000 }, async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n",
    );
    const bodyHead = commitAll(dir, "body");
    const bodyResult = await direct(dir, base);
    expect(bodyResult.symbolChanges.map((s) => s.kind)).toContain("body-changed");

    void bodyHead;
    const second = repoWithAdd();
    writeFileSync(
      path.join(second.dir, "math.ts"),
      "export function add(a: number, b: number): number {\n  // sums the inputs\n  return a + b;\n}\n",
    );
    commitAll(second.dir, "comment");
    const commentResult = await direct(second.dir, second.base);
    expect(commentResult.symbolChanges.map((s) => s.kind)).toEqual(["comment-only"]);
  });

  it("reports an export change", async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    commitAll(dir, "unexport");
    const result = await direct(dir, base);
    expect(result.symbolChanges.map((s) => s.kind)).toContain("export-changed");
  });

  it("reports added and deleted symbol files", async () => {
    const dir = initRepo();
    writeFileSync(path.join(dir, "gone.ts"), "export const gone = 1;\n");
    writeFileSync(path.join(dir, "stay.ts"), "export const stay = 1;\n");
    const base = commitAll(dir, "base");
    rmSync(path.join(dir, "gone.ts"));
    writeFileSync(path.join(dir, "fresh.ts"), "export const fresh = 2;\n");
    commitAll(dir, "swap");
    const result = await direct(dir, base);
    const kinds = result.symbolChanges.map((s) => `${s.kind}:${s.targetPath.display}`).sort();
    expect(kinds).toContain("symbol-deleted:gone.ts");
    expect(kinds).toContain("symbol-added:fresh.ts");
    expect(result.headArtifacts.files.map((f) => f.path)).not.toContain("gone.ts");
    expect(result.baseArtifacts.files.map((f) => f.path)).not.toContain("fresh.ts");
  });

  it("pairs renamed-file symbols at probable certainty (ADR-026 cap)", async () => {
    const { dir, base } = repoWithAdd();
    git(dir, "mv", "math.ts", "calc.ts");
    writeFileSync(
      path.join(dir, "calc.ts"),
      "export function add(a: number, b: number): number {\n  return a * b;\n}\n",
    );
    commitAll(dir, "rename+body");
    const result = await direct(dir, base);
    expect(result.changeSet.files.map((f) => f.kind)).toContain("renamed");
    const change = result.symbolChanges.find((s) => s.oldSymbolId !== undefined);
    expect(change).toMatchObject({ kind: "body-changed", certainty: "probable" });
  });

  it("produces no symbol changes for mode-only changes", async () => {
    const dir = initRepo();
    writeFileSync(path.join(dir, "run.ts"), "export const run = 1;\n");
    const base = commitAll(dir, "base");
    if (process.platform === "win32") {
      git(dir, "update-index", "--chmod=+x", "run.ts");
    } else {
      chmodSync(path.join(dir, "run.ts"), 0o755);
      git(dir, "add", "run.ts");
    }
    git(dir, "commit", "-qm", "mode");
    const result = await direct(dir, base);
    expect(result.changeSet.files.map((f) => f.kind)).toEqual(["mode-only"]);
    expect(result.symbolChanges).toEqual([]);
  });

  it("matches filesystem analysis for the head snapshot of a clean repo", async () => {
    const dir = initRepo();
    writeFileSync(path.join(dir, "util.ts"), "export function util(): number {\n  return 1;\n}\n");
    writeFileSync(
      path.join(dir, "main.ts"),
      "import { util } from \"./util.js\";\nexport const value = util();\n",
    );
    const base = commitAll(dir, "base");
    const result = await direct(dir, base);
    const fsArtifacts = await analyzeManifest(await scanRepository(dir, {}));
    expect(result.headArtifacts.files).toEqual(fsArtifacts.files);
    expect(result.headArtifacts.symbols).toEqual(fsArtifacts.symbols);
    expect(result.headArtifacts.edges).toEqual(fsArtifacts.edges);
    expect(result.headArtifacts.stats).toEqual(fsArtifacts.stats);
    expect(result.symbolChanges).toEqual([]);
  });

  it("applies committed .gitignore and .changeimpactignore in virtual scans", async () => {
    const dir = initRepo();
    writeFileSync(path.join(dir, ".gitignore"), "ignored.ts\n");
    writeFileSync(path.join(dir, ".changeimpactignore"), "ci-ignored.ts\n");
    writeFileSync(path.join(dir, "ignored.ts"), "export const i = 1;\n");
    writeFileSync(path.join(dir, "ci-ignored.ts"), "export const c = 1;\n");
    writeFileSync(path.join(dir, "keep.ts"), "export const keep = 1;\n");
    git(dir, "add", "-A");
    git(dir, "add", "-f", "ignored.ts", "ci-ignored.ts");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "ignored.ts"), "export const i = 2;\n");
    writeFileSync(path.join(dir, "keep.ts"), "export const keep = 2;\n");
    git(dir, "add", "-A");
    git(dir, "add", "-f", "ignored.ts");
    git(dir, "commit", "-qm", "head");
    const result = await direct(dir, base);
    expect(result.headManifest.files.map((f) => f.path)).toEqual(["keep.ts"]);
    expect(result.headArtifacts.files.map((f) => f.path)).toEqual(["keep.ts"]);
    // Git still reports the ignored file change; mapping falls back to file-level.
    expect(result.changeSet.files.map((f) => f.newPath?.display)).toContain("ignored.ts");
    expect(
      result.symbolChanges.some(
        (s) => s.kind === "file-level" && s.targetPath.display === "ignored.ts",
      ),
    ).toBe(true);
    expect(
      result.symbolMappingGaps.some(
        (g) => g.code === "unmapped-line-range" && g.filePath === "ignored.ts",
      ),
    ).toBe(true);
  });

  it("gaps oversize blobs via sentinels without failing the analysis", async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b + 1000;\n}\n",
    );
    commitAll(dir, "bigger");
    const result = await direct(dir, base, { scanConfig: { maxFileBytes: 32 } });
    expect(result.baseManifest.files).toEqual([]);
    expect(result.headManifest.files).toEqual([]);
    expect(result.baseManifest.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "file-too-large", filePath: "math.ts" }),
      ]),
    );
    expect(result.changeSet.files.map((f) => f.kind)).toEqual(["modified"]);
  });

  it("excludes committed symlink entries from virtual manifests", async () => {
    const { dir, base } = repoWithAdd();
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: dir,
      shell: false,
      encoding: "utf8",
      input: "math.ts\n",
    });
    expect(blob.status).toBe(0);
    git(dir, "update-index", "--add", "--cacheinfo", `120000,${blob.stdout.trim()},link.ts`);
    git(dir, "commit", "-qm", "link");
    const result = await direct(dir, base);
    expect(result.headManifest.files.map((f) => f.path)).not.toContain("link.ts");
    expect(result.headArtifacts.files.map((f) => f.path)).not.toContain("link.ts");
    expect(result.changeSet.files.some((f) => f.newPath?.display === "link.ts")).toBe(true);
  });

  it("is deterministic across runs", async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    );
    commitAll(dir, "change");
    const first = await direct(dir, base);
    const second = await direct(dir, base);
    expect(second.symbolChanges).toEqual(first.symbolChanges);
    expect(second.symbolMappingGaps).toEqual(first.symbolMappingGaps);
    expect(second.headArtifacts.stats).toEqual(first.headArtifacts.stats);
    expect(second.baseManifest.files.map((f) => f.path)).toEqual(
      first.baseManifest.files.map((f) => f.path),
    );
  });

  it("fails typed when symbol-mapping gaps exceed maxGaps", async () => {
    const dir = initRepo();
    const lines = Array.from({ length: 20 }, (_, i) => `line${i}`);
    writeFileSync(path.join(dir, "notes.txt"), `${lines.join("\n")}\n`);
    const base = commitAll(dir, "base");
    const changed = [...lines];
    changed[1] = "CHANGED-1";
    changed[18] = "CHANGED-18";
    writeFileSync(path.join(dir, "notes.txt"), `${changed.join("\n")}\n`);
    commitAll(dir, "two hunks");
    await expect(direct(dir, base, { scanConfig: { maxGaps: 1 } })).rejects.toMatchObject({
      code: "E_LIMIT_EXCEEDED",
    });
    // Same analysis under the default gap budget succeeds with file-level gaps.
    const ok = await direct(dir, base);
    expect(ok.symbolChanges.filter((s) => s.kind === "file-level")).toHaveLength(2);
    expect(ok.symbolMappingGaps.filter((g) => g.code === "unmapped-line-range")).toHaveLength(2);
  });

  it("analyzes the captured worktree manifest on the head side", async () => {
    const { dir, base } = repoWithAdd();
    writeFileSync(
      path.join(dir, "math.ts"),
      "export function add(a: number, b: number): number {\n  return a * b;\n}\n",
    );
    const result = await runChangeAnalysis({
      root: dir,
      base,
      head: "WORKING_TREE",
      comparison: "direct",
    });
    expect(result.headKind).toBe("working-tree");
    const baseFn = result.baseArtifacts.symbols.find((s) => s.name === "add");
    const headFn = result.headArtifacts.symbols.find((s) => s.name === "add");
    expect(baseFn).toBeDefined();
    expect(headFn).toBeDefined();
    expect(headFn?.bodyHash).not.toBe(baseFn?.bodyHash);
    // Worktree files carry no hunks yet (M2-5 limitation), so no symbol changes.
    expect(result.symbolChanges).toEqual([]);
  });
});
