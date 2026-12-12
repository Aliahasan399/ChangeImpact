import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runChangeAnalysis } from "@changeimpact/engine";
import {
  buildChangeReport,
  parseChangeReport,
  stringifyChangeReport,
  type ChangeReport,
} from "@changeimpact/report";
import {
  createFixtureCRepo,
  removeFixtureCRepo,
  type FixtureCRepo,
} from "../../../test/helpers/fixture-c.js";
import { fixturePath } from "../../../test/helpers/repo.js";

/**
 * Fixture Repo C golden (Phase 2 acceptance): base→head history covering
 * add/delete/modify/rename, signature/body/export/comment-only/added/
 * deleted symbol changes, mode-only, binary, and an unusual filename.
 * The golden comparison normalizes exactly the fields that legitimately
 * vary by host — `analysisId` (hashes the Git version), `gitVersion`, and
 * `repositoryId` (temp-path digest) — mirroring the ADR-025
 * version-independent `changeDigest` idea while asserting every change
 * fact (including commit OIDs, snapshot IDs, and change IDs) byte-for-byte
 * otherwise. Commit OIDs are reproducible because the fixture helper pins
 * author/committer name, email, and dates.
 */

let repo: FixtureCRepo | undefined;
afterEach(() => {
  if (repo !== undefined) {
    removeFixtureCRepo(repo.dir);
    repo = undefined;
  }
});

function buildReport(result: Awaited<ReturnType<typeof runChangeAnalysis>>): ChangeReport {
  return buildChangeReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
  });
}

function normalize(report: ChangeReport): unknown {
  const clone = JSON.parse(stringifyChangeReport(report)) as ChangeReport;
  clone.scan.analysisId = "ANALYSIS_ID";
  clone.scan.gitVersion = "GIT_VERSION";
  clone.scan.repositoryId = "REPOSITORY_ID";
  return clone;
}

describe("Fixture Repo C (golden change report)", () => {
  it("matches the golden report and the exact expected change sets", { timeout: 120_000 }, async () => {
    repo = createFixtureCRepo();
    const result = await runChangeAnalysis({
      root: repo.dir,
      base: repo.base,
      head: repo.head,
      comparison: "direct",
    });
    const report = buildReport(result);
    expect(parseChangeReport(report)).toEqual(report);

    const kindsByPath = new Map(
      report.files.map((f) => [(f.newPath ?? f.oldPath)?.display, f.kind]),
    );
    expect(kindsByPath.get("assets/blob.dat")).toBe("modified");
    expect(kindsByPath.get("src/added.ts")).toBe("added");
    expect(kindsByPath.get("src/deleted.ts")).toBe("deleted");
    expect(kindsByPath.get("src/math.ts")).toBe("modified");
    expect(kindsByPath.get("src/new-name.ts")).toBe("renamed");
    expect(kindsByPath.get("src/run.ts")).toBe("mode-only");
    expect(kindsByPath.get("src/with space.ts")).toBe("modified");
    expect(kindsByPath.has("src/unchanged.ts")).toBe(false);
    expect(kindsByPath.has("src/copy-source.ts")).toBe(false);

    const mathKinds = report.symbolChanges
      .filter((s) => s.targetPath.display === "src/math.ts")
      .map((s) => s.kind)
      .sort();
    expect(mathKinds).toEqual([
      "body-changed",
      "comment-only",
      "export-changed",
      "signature-changed",
      "symbol-added",
      "symbol-deleted",
    ]);
    const renameChange = report.symbolChanges.find(
      (s) => s.targetPath.display === "src/new-name.ts",
    );
    expect(renameChange).toMatchObject({ kind: "body-changed", certainty: "probable" });
    expect(
      report.files.find((f) => f.kind === "mode-only")?.modeChanged,
    ).toBe(true);
    expect(report.files.find((f) => f.binary)?.gaps).toEqual([
      expect.objectContaining({ code: "binary-diff", count: 1 }),
    ]);

    const golden = JSON.parse(
      readFileSync(
        path.join(fixturePath("fixture-c"), "expected-change-report.json"),
        "utf8",
      ),
    ) as unknown;
    expect(normalize(report)).toEqual(golden);
  });

  it("is byte-deterministic across runs", { timeout: 120_000 }, async () => {
    repo = createFixtureCRepo();
    const first = buildReport(
      await runChangeAnalysis({
        root: repo.dir,
        base: repo.base,
        head: repo.head,
        comparison: "direct",
      }),
    );
    const second = buildReport(
      await runChangeAnalysis({
        root: repo.dir,
        base: repo.base,
        head: repo.head,
        comparison: "direct",
      }),
    );
    expect(stringifyChangeReport(second)).toBe(stringifyChangeReport(first));
  });

  it("detects copies only when opted in (modified-source candidate)", { timeout: 120_000 }, async () => {
    repo = createFixtureCRepo();
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: repo!.dir, shell: false, encoding: "utf8" });
    const originalPath = path.join(repo.dir, "src", "copy-source.ts");
    const original = readFileSync(originalPath, "utf8");
    // Modify the source so it enters Git's copy-candidate pool, and add an
    // exact copy of its base content as a new file.
    const modified = original.replace("return 7;", "return 8;");
    writeFileSync(originalPath, modified);
    writeFileSync(path.join(repo.dir, "src", "copied.ts"), original);
    expect(git("add", "-A").status).toBe(0);
    expect(git("commit", "-qm", "copy").status).toBe(0);
    const head = git("rev-parse", "HEAD").stdout.trim();

    const result = await runChangeAnalysis({
      root: repo.dir,
      base: repo.head,
      head,
      comparison: "direct",
      gitConfig: { detectCopies: true, copyThreshold: 80 },
    });
    const copied = result.changeSet.files.find(
      (f) => f.newPath?.display === "src/copied.ts",
    );
    expect(copied?.kind).toBe("copied");
    expect(copied?.copySource?.display).toBe("src/copy-source.ts");
  });

  it("dirty worktree: captured head manifest reflects unstaged content", { timeout: 120_000 }, async () => {
    repo = createFixtureCRepo();
    const mathPath = path.join(repo.dir, "src", "math.ts");
    const headContent = readFileSync(mathPath, "utf8");
    writeFileSync(mathPath, headContent.replace("return a * b + 1;", "return a * b + 2;"));
    const result = await runChangeAnalysis({
      root: repo.dir,
      base: repo.base,
      head: "WORKING_TREE",
      comparison: "direct",
    });
    expect(result.headKind).toBe("working-tree");
    // File-level kinds come from the probe vs the effective base: math.ts
    // is modified relative to base. Worktree files carry no hunks (M2-5),
    // so symbol changes are empty by construction while the captured head
    // artifacts show the dirty body.
    expect(
      result.changeSet.files.some(
        (f) => f.kind === "modified" && f.newPath?.display === "src/math.ts",
      ),
    ).toBe(true);
    expect(result.symbolChanges).toEqual([]);
    const headMul = result.headArtifacts.symbols.find((s) => s.name === "mul");
    const baseMul = result.baseArtifacts.symbols.find((s) => s.name === "mul");
    expect(headMul?.bodyHash).not.toBe(baseMul?.bodyHash);
  });
});
