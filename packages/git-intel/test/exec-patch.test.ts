import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GitRunner,
  parsePatchSections,
  parseRawDiff,
  patchHeaderLine,
  readPatchFeed,
  rawDiffCommitArgs,
  serializeQuoteTwo,
  type RawDiffRecord,
} from "@changeimpact/git-intel";

/**
 * ADR-030 T6 grammar coverage: hand-built byte fixtures for serializers,
 * section metadata, index rules, hunk parsing and bijection, plus a
 * real-Git end-to-end section count check in a temp repository.
 */

const Z40 = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const OPTS = { maxRecords: 100, maxPathBytes: 4096, retainSpans: true } as const;
const PARSE_OPTS = { maxHunks: 50_000, maxHunkLines: 100_000 } as const;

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

function fedRecord(buffer: Buffer): RawDiffRecord {
  const parsed = parseRawDiff(buffer, OPTS);
  const first = parsed.records[0];
  if (!first) throw new Error("fixture produced no record");
  return first;
}

const modifyRecord = (): RawDiffRecord =>
  fedRecord(recordBytes("M", [pb("a.txt")]));

describe("serializers", () => {
  it("quoteTwo leaves plain tokens bare and quotes the whole prefix+path pair when needed", () => {
    expect(serializeQuoteTwo("a/", pb("a.txt")).toString("ascii")).toBe("a/a.txt");
    expect(serializeQuoteTwo("a/", pb('a"b.txt')).toString("ascii")).toBe('"a/a\\"b.txt"');
    expect(serializeQuoteTwo("a/", Buffer.from([0x61, 0x80, 0x2e])).toString("ascii")).toBe(
      '"a/a\\200."',
    );
  });

  it("builds exact byte headers for plain, quoted, and rename records", () => {
    expect(patchHeaderLine(modifyRecord()).toString("ascii")).toBe("diff --git a/a.txt b/a.txt");
    const weird = fedRecord(recordBytes("M", [Buffer.from([0x61, 0x22, 0x62, 0x5c, 0x63, 0x0a, 0x64, 0x80])]));
    expect(patchHeaderLine(weird).toString("ascii")).toBe(
      'diff --git "a/a\\"b\\\\c\\nd\\200" "b/a\\"b\\\\c\\nd\\200"',
    );
    const rename = fedRecord(recordBytes("R100", [pb("old.txt"), pb("new.txt")]));
    expect(patchHeaderLine(rename).toString("ascii")).toBe("diff --git a/old.txt b/new.txt");
  });
});

describe("section parsing happy paths", () => {
  it("parses a plain modify section with mode suffix", () => {
    const rec = modifyRecord();
    const patch = sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-old",
      "+new",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.binary).toBe(false);
    expect(sections[0]?.hunks).toEqual([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
  });

  it("accepts independent abbreviation lengths and omitted counts", () => {
    const rec = modifyRecord();
    const patch = sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaaa..bbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1,2 @@",
      "-old",
      "+new",
      "+new2",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections[0]?.hunks).toEqual([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }]);
  });

  it("parses binary sections with no hunks", () => {
    const rec = fedRecord(recordBytes("M", [pb("bin.dat")]));
    const patch = sec(
      "diff --git a/bin.dat b/bin.dat",
      "index aaaaaaa..bbbbbbb 100644",
      "Binary files a/bin.dat and b/bin.dat differ",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections[0]?.binary).toBe(true);
    expect(sections[0]?.hunks).toEqual([]);
  });

  it("accepts empty-add sections with labels and zero hunks", () => {
    const rec = fedRecord(recordBytes("A", [pb("empty.txt")], "000000", "100644", Z40, A));
    const patch = sec(
      "diff --git a/empty.txt b/empty.txt",
      "new file mode 100644",
      "index 0000000..aaaaaaa",
      "--- /dev/null",
      "+++ b/empty.txt",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections[0]?.hunks).toEqual([]);
    expect(sections[0]?.binary).toBe(false);
  });

  it("parses rename metadata with similarity and strict from/to decoding", () => {
    const rec = fedRecord(recordBytes("R087", [pb("old.txt"), pb("new.txt")], "100644", "100755"));
    const patch = sec(
      "diff --git a/old.txt b/new.txt",
      "old mode 100644",
      "new mode 100755",
      "similarity index 87%",
      "rename from old.txt",
      "rename to new.txt",
      "index aaaaaaa..bbbbbbb",
      "--- a/old.txt",
      "+++ b/new.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections[0]?.record).toBe(rec);
    expect(sections[0]?.hunks).toHaveLength(1);
  });

  it("does not split sections on hunk-body content that looks like a header", () => {
    const rec = modifyRecord();
    const patch = sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-diff --git a/fake b/fake",
      "+real",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections).toHaveLength(1);
  });

  it("handles insertions, deletions, and no-newline markers", () => {
    const rec = modifyRecord();
    const patch = sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,0 +2,2 @@",
      "+ins1",
      "+ins2",
      "\\ No newline at end of file",
      "@@ -5,1 +6,0 @@",
      "-gone",
      "\\ No newline at end of file",
    );
    const sections = parsePatchSections(patch, [rec], PARSE_OPTS);
    expect(sections[0]?.hunks).toEqual([
      { oldStart: 1, oldLines: 0, newStart: 2, newLines: 2 },
      { oldStart: 5, oldLines: 1, newStart: 6, newLines: 0 },
    ]);
  });

  it("applies the TAB rule to labels whose token contains a space", () => {
    const rec = fedRecord(recordBytes("M", [pb("a b.txt")]));
    const patch = sec(
      "diff --git a/a b.txt b/a b.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a b.txt\t",
      "+++ b/a b.txt\t",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(parsePatchSections(patch, [rec], PARSE_OPTS)).toHaveLength(1);
  });
});

describe("grammar and bijection rejections (all E_GIT)", () => {
  const rec = modifyRecord();
  const good = () =>
    sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );

  it.each([
    ["empty patch for one fed record", Buffer.alloc(0)],
    ["surplus section", Buffer.concat([good(), good()])],
    ["unknown section header", sec(
      "diff --git a/other.txt b/other.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/other.txt",
      "+++ b/other.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    )],
    ["data before first header", Buffer.concat([Buffer.from("junk\n"), good()])],
    ["bad index abbreviation (not a prefix)", sec(
      "diff --git a/a.txt b/a.txt",
      "index ccccccc..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    )],
    ["missing index mode suffix", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    )],
    ["context line in hunk body", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      " ctx",
      "+y",
    )],
    ["hunk count mismatch", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,1 @@",
      "-x",
      "+y",
    )],
    ["both-zero hunk counts", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -0,0 +0,0 @@",
    )],
    ["overlapping hunks", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      "-a",
      "-b",
      "+c",
      "+d",
      "@@ -2,1 +2,1 @@",
      "-e",
      "+f",
    )],
    ["misplaced no-newline marker", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "\\ No newline at end of file",
      "-x",
      "+y",
    )],
    ["missing hunks for modify", sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
    )],
  ])("rejects %s", (_name, patch) => {
    expect(() => parsePatchSections(patch, [rec], PARSE_OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("rejects crossed rename/copy headers, swapped paths, wrong similarity, and dissimilarity", () => {
    const rename = fedRecord(recordBytes("R087", [pb("o.txt"), pb("n.txt")]));
    const crossed = sec(
      "diff --git a/o.txt b/n.txt",
      "similarity index 87%",
      "copy from o.txt",
      "copy to n.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/o.txt",
      "+++ b/n.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(() => parsePatchSections(crossed, [rename], PARSE_OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    const swapped = sec(
      "diff --git a/o.txt b/n.txt",
      "similarity index 87%",
      "rename from n.txt",
      "rename to o.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/o.txt",
      "+++ b/n.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(() => parsePatchSections(swapped, [rename], PARSE_OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    const wrongSim = sec(
      "diff --git a/o.txt b/n.txt",
      "similarity index 88%",
      "rename from o.txt",
      "rename to n.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/o.txt",
      "+++ b/n.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(() => parsePatchSections(wrongSim, [rename], PARSE_OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
    const dissimilarity = sec(
      "diff --git a/o.txt b/n.txt",
      "dissimilarity index 12%",
      "similarity index 87%",
      "rename from o.txt",
      "rename to n.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/o.txt",
      "+++ b/n.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(() => parsePatchSections(dissimilarity, [rename], PARSE_OPTS)).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("enforces aggregate hunk limits with E_LIMIT_EXCEEDED", () => {
    const patch = sec(
      "diff --git a/a.txt b/a.txt",
      "index aaaaaaa..bbbbbbb 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
    );
    expect(() =>
      parsePatchSections(patch, [rec], { maxHunks: 0 + 1, maxHunkLines: 1 }),
    ).toThrow(expect.objectContaining({ code: "E_LIMIT_EXCEEDED" }));
  });
});

describe("real-Git end-to-end bijection", () => {
  it("sections bijectively cover fed records in a temp repository", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-patch-"));
    const git = (...args: string[]): string => {
      const r = spawnSync("git", args, { cwd: dir, shell: false, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    try {
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
      writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
      const renameBody = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n") + "\n";
      writeFileSync(path.join(dir, "old.txt"), renameBody);
      git("add", "-A");
      git("commit", "-qm", "v1");
      const base = git("rev-parse", "HEAD");
      writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
      writeFileSync(path.join(dir, "bin.dat"), Buffer.from([0, 9, 2, 3, 255]));
      git("mv", "old.txt", "new.txt");
      writeFileSync(
        path.join(dir, "new.txt"),
        renameBody.replace("line5", "lineFiveChanged"),
      );
      git("add", "-A");
      git("commit", "-qm", "v2");
      const head = git("rev-parse", "HEAD");

      const runner = new GitRunner(dir);
      const raw = await runner.run(rawDiffCommitArgs(base, head, runner.config));
      const parsed = parseRawDiff(raw.stdout, {
        maxRecords: 100,
        maxPathBytes: 4096,
        retainSpans: true,
      });
      const feed = await readPatchFeed(runner, raw.stdout, parsed.records, parsed.spans ?? []);
      const sections = parsePatchSections(feed.patch, feed.fed, {
        maxHunks: 50_000,
        maxHunkLines: 100_000,
      });
      expect(sections).toHaveLength(feed.fed.length);
      expect(feed.fed.length).toBeGreaterThanOrEqual(3);
      expect(sections.some((s) => s.binary)).toBe(true);
      expect(sections.some((s) => s.record.kind === "rename")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
