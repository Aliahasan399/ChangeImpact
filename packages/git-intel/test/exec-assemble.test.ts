import { describe, expect, it } from "vitest";
import {
  assembleGitChangeSet,
  classifyRawRecords,
  parsePatchSections,
  parseRawDiff,
} from "@changeimpact/git-intel";

/**
 * ADR-030 §25–§27 assembly: FileChange construction (always-boolean
 * modeChanged, absent-field omission, similarity/copySource rules),
 * per-file gaps as truth with ordered changeset projection, and complete
 * statistics invariants.
 */

const Z40 = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const OPTS = { maxRecords: 100, maxPathBytes: 4096, retainSpans: true } as const;

function recordBytes(
  statusToken: string,
  paths: readonly Buffer[],
  oldMode = "100644",
  newMode = "100644",
  oldOid: string = A,
  newOid: string = B,
): Buffer {
  const header = Buffer.from(
    `:${oldMode} ${newMode} ${oldOid} ${newOid} ${statusToken}\0`,
    "ascii",
  );
  const parts: Buffer[] = [header];
  for (const p of paths) parts.push(p, Buffer.from([0]));
  return Buffer.concat(parts);
}
const pb = (s: string): Buffer => Buffer.from(s, "utf8");
const sec = (...lines: string[]): Buffer => Buffer.from(lines.join("\n") + "\n", "utf8");

function mixedSetup() {
  const buffer = Buffer.concat([
    recordBytes("A", [pb("a-add.txt")], "000000", "100644", Z40, A),
    recordBytes("M", [pb("b-mod.txt")], "100644", "100644", A, B),
    recordBytes("M", [pb("c-bin.dat")], "100644", "100644", B, C),
    recordBytes("C087", [pb("c-src.txt"), pb("c-dst.txt")], "100644", "100644", D, A),
    recordBytes("X", [pb("x.txt")], "100644", "100644", A, B),
    recordBytes("M", [pb("m-mode.txt")], "100644", "100755", A, A),
    recordBytes("R100", [pb("r-old.txt"), pb("r-new.txt")], "100644", "100644", B, B),
  ]);
  const parsed = parseRawDiff(buffer, OPTS);
  const classified = classifyRawRecords(parsed.records);
  const patch = Buffer.concat([
    sec(
      "diff --git a/a-add.txt b/a-add.txt",
      "new file mode 100644",
      `index ${"0".repeat(7)}..${A.slice(0, 7)}`,
      "--- /dev/null",
      "+++ b/a-add.txt",
    ),
    sec(
      "diff --git a/b-mod.txt b/b-mod.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/b-mod.txt",
      "+++ b/b-mod.txt",
      "@@ -1,1 +1,1 @@",
      "-old",
      "+new",
    ),
    sec(
      "diff --git a/c-bin.dat b/c-bin.dat",
      "index bbbbbbb..ccccccc 100644",
      "Binary files a/c-bin.dat and b/c-bin.dat differ",
    ),
    sec(
      "diff --git a/c-src.txt b/c-dst.txt",
      "similarity index 87%",
      "copy from c-src.txt",
      "copy to c-dst.txt",
      "index ddddddd..aaaaaaa 100644",
      "--- a/c-src.txt",
      "+++ b/c-dst.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    ),
  ]);
  const sections = parsePatchSections(patch, classified.candidates, {
    maxHunks: 50_000,
    maxHunkLines: 100_000,
  });
  return { parsed, classified, sections };
}

const baseInput = (overrides: Partial<Parameters<typeof assembleGitChangeSet>[0]> = {}) => {
  const { parsed, classified, sections } = mixedSetup();
  return {
    records: parsed.records,
    sections,
    synthesized: classified.synthesized,
    baseSnapshotId: "b".repeat(64),
    headSnapshotId: "h".repeat(64),
    comparison: "direct" as const,
    maxGaps: 500,
    ...overrides,
  };
};

describe("assembleGitChangeSet", () => {
  it("assembles fed and synthesized entries with complete statistics", () => {
    const changeSet = assembleGitChangeSet(baseInput());
    expect(changeSet.files).toHaveLength(7);
    expect(changeSet.stats).toEqual({
      added: 1,
      deleted: 0,
      modified: 2,
      renamed: 1,
      copied: 1,
      typeChanged: 0,
      modeOnly: 1,
      unsupported: 1,
      fed: 4,
      binary: 1,
      hunks: 2,
      unmappedLineRanges: 0,
    });
    const kindSum =
      changeSet.stats.added +
      changeSet.stats.deleted +
      changeSet.stats.modified +
      changeSet.stats.renamed +
      changeSet.stats.copied +
      changeSet.stats.typeChanged +
      changeSet.stats.modeOnly +
      changeSet.stats.unsupported;
    expect(kindSum).toBe(changeSet.files.length);
    expect(changeSet.stats.binary).toBeLessThanOrEqual(changeSet.stats.fed);
    expect(changeSet.stats.hunks).toBe(
      changeSet.files.reduce((sum, f) => sum + f.hunks.length, 0),
    );
  });

  it("omits absent sides and always sets boolean modeChanged", () => {
    const changeSet = assembleGitChangeSet(baseInput());
    const added = changeSet.files.find((f) => f.kind === "added");
    expect(added).toBeDefined();
    expect("oldPath" in (added as object)).toBe(false);
    expect("oldOid" in (added as object)).toBe(false);
    expect("oldMode" in (added as object)).toBe(false);
    expect(added?.modeChanged).toBe(false);

    const modeOnly = changeSet.files.find((f) => f.kind === "mode-only");
    expect(modeOnly?.modeChanged).toBe(true);
    expect(modeOnly?.hunks).toEqual([]);
    expect(modeOnly?.binary).toBe(false);

    for (const file of changeSet.files) {
      expect(typeof file.modeChanged).toBe("boolean");
      expect(file.id).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("sets similarity only for R/C and copySource only for copies", () => {
    const changeSet = assembleGitChangeSet(baseInput());
    const copied = changeSet.files.find((f) => f.kind === "copied");
    expect(copied?.similarity).toBe(87);
    expect(copied?.copySource?.display).toBe("c-src.txt");
    const renamed = changeSet.files.find((f) => f.kind === "renamed");
    expect(renamed?.similarity).toBe(100);
    expect("copySource" in (renamed as object)).toBe(false);
    const modified = changeSet.files.find((f) => f.kind === "modified" && !f.binary);
    expect("similarity" in (modified as object)).toBe(false);
  });

  it("projects per-file gaps in file order with correct codes and details", () => {
    const changeSet = assembleGitChangeSet(baseInput());
    expect(changeSet.gaps).toEqual(changeSet.files.flatMap((f) => f.gaps));
    const byCode = new Map(changeSet.gaps.map((g) => [g.code, g]));
    expect(byCode.get("git-unknown-status")).toMatchObject({
      detail: "raw-status-X",
      count: 1,
      filePath: "x.txt",
    });
    expect(byCode.get("mode-only-change")).toMatchObject({
      detail: "same-oid-mode-change",
      count: 1,
    });
    expect(byCode.get("binary-diff")).toMatchObject({
      detail: "binary-marker",
      count: 1,
      filePath: "c-bin.dat",
    });
    const binaryFile = changeSet.files.find((f) => f.binary);
    expect(binaryFile?.hunks).toEqual([]);
    expect(binaryFile?.gaps).toHaveLength(1);
  });

  it("enforces maxGaps on the projected gaps", () => {
    expect(() => assembleGitChangeSet(baseInput({ maxGaps: 1 }))).toThrow(
      expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }),
    );
  });

  it("rejects unaccounted records atomically", () => {
    const dropped = baseInput();
    expect(() =>
      assembleGitChangeSet({
        ...dropped,
        sections: dropped.sections.slice(1),
      }),
    ).toThrow(expect.objectContaining({ code: "E_GIT" }));
  });

  it("is deterministic across repeated assembly", () => {
    expect(assembleGitChangeSet(baseInput())).toEqual(assembleGitChangeSet(baseInput()));
  });

  it("carries mergeBase only when provided", () => {
    const without = assembleGitChangeSet(baseInput());
    expect("mergeBase" in without).toBe(false);
    const withBase = assembleGitChangeSet(baseInput({ mergeBase: "m".repeat(40) }));
    expect(withBase.mergeBase).toBe("m".repeat(40));
  });
});
