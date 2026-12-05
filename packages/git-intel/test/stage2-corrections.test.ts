import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveGitConfig } from "@changeimpact/core";
import {
  assertGitExecutable,
  GitRepository,
  parsePorcelainStatus,
  parseRawDiff,
  validatePathspec,
} from "@changeimpact/git-intel";
import {
  createGitFixture,
  git,
  gitAvailable,
  removeGitFixture,
} from "../../../test/helpers/git.js";

const available = await gitAvailable();
const fixtures: string[] = [];
const config = resolveGitConfig({ includeUntracked: true });

async function fixture(files: Record<string, string> = { "a.ts": "one\n" }): Promise<string> {
  const root = await createGitFixture({ files });
  fixtures.push(root);
  return root;
}

function gitBuffer(
  root: string,
  args: readonly string[],
  input?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd: root,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => err.push(Buffer.from(chunk)));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(out));
        return;
      }
      reject(new Error(`git exited ${String(code)}: ${Buffer.concat(err).toString("utf8")}`));
    });
    child.stdin.end(input);
  });
}

afterEach(async () => {
  for (const root of fixtures.splice(0)) await removeGitFixture(root);
});

const ZERO = "0".repeat(40);

function rawRecord(
  mode1: Buffer,
  mode2: Buffer,
  oid1: Buffer,
  oid2: Buffer,
  status: Buffer,
  pathBytes: Buffer = Buffer.from("a.ts"),
): Buffer {
  return Buffer.concat([
    Buffer.from(":"), mode1, Buffer.from(" "), mode2, Buffer.from(" "),
    oid1, Buffer.from(" "), oid2, Buffer.from(" "), status, Buffer.from([0]),
    pathBytes, Buffer.from([0]),
  ]);
}
const hex64 = (char: string): Buffer => Buffer.from(char.repeat(40), "ascii");
const ascii = (value: string): Buffer => Buffer.from(value, "ascii");

describe("Stage 2 corrections — raw diff byte validation", () => {
  it("rejects high-bit mode bytes that decode to a valid-looking mode", () => {
    const hiMode = Buffer.from([0xb1, 0xb0, 0xb0, 0xb6, 0xb4, 0xb4]); // decodes to 100644
    expect(() => parseRawDiff(rawRecord(hiMode, ascii("000000"), Buffer.from(ZERO, "ascii"), hex64("a"), ascii("A")), { maxRecords: 10, maxPathBytes: 128 })).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("rejects high-bit OID bytes", () => {
    const hiOid = Buffer.from([0xe1, ...Array.from({ length: 39 }, () => 0x61)]); // leading 'a' with high bit
    expect(() => parseRawDiff(rawRecord(ascii("000000"), ascii("100644"), Buffer.from(ZERO, "ascii"), hiOid, ascii("A")), { maxRecords: 10, maxPathBytes: 128 })).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("rejects high-bit M score bytes", () => {
    expect(() => parseRawDiff(rawRecord(ascii("100644"), ascii("100644"), hex64("a"), hex64("b"), Buffer.from([0x4d, 0xb1, 0xb0, 0xb0])), { maxRecords: 10, maxPathBytes: 128 })).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });

  it("rejects high-bit status byte", () => {
    expect(() => parseRawDiff(rawRecord(ascii("100644"), ascii("100644"), hex64("a"), hex64("b"), Buffer.from([0xc1])), { maxRecords: 10, maxPathBytes: 128 })).toThrow(
      expect.objectContaining({ code: "E_GIT" }),
    );
  });
});

describe("Stage 2 corrections — porcelain duplicate destinations", () => {
  function renameRecord(source: string, destination: string, kind: "R " | "C "): Buffer {
    return Buffer.concat([
      Buffer.from(`${kind} `, "ascii"), Buffer.from(destination, "utf8"), Buffer.from([0]),
      Buffer.from(source, "utf8"), Buffer.from([0]),
    ]);
  }

  it("rejects two renames claiming the same destination", () => {
    const bytes = Buffer.concat([renameRecord("a.ts", "same.ts", "R "), renameRecord("b.ts", "same.ts", "R ")]);
    expect(() => parsePorcelainStatus(bytes, { maxRecords: 10, maxPathBytes: 4096 })).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "duplicate-destination" }) }),
    );
  });

  it("rejects rename and copy claiming the same destination", () => {
    const bytes = Buffer.concat([renameRecord("a.ts", "same.ts", "R "), renameRecord("b.ts", "same.ts", "C ")]);
    expect(() => parsePorcelainStatus(bytes, { maxRecords: 10, maxPathBytes: 4096 })).toThrow(
      expect.objectContaining({ code: "E_GIT", details: expect.objectContaining({ reason: "duplicate-destination" }) }),
    );
  });

  it("accepts rename and copy with distinct destinations", () => {
    const bytes = Buffer.concat([renameRecord("a.ts", "one.ts", "R "), renameRecord("b.ts", "two.ts", "C ")]);
    expect(() => parsePorcelainStatus(bytes, { maxRecords: 10, maxPathBytes: 4096 })).not.toThrow();
  });
});

describe.skipIf(!available)("Stage 2 corrections — Git integration", () => {
  it("reads invalid-UTF-8 tree paths through readTree", async () => {
    const root = await fixture();
    const blob = (await gitBuffer(root, ["hash-object", "-w", "--stdin"], Buffer.from("weird\n"))).toString("ascii").trim();
    const badName = Buffer.from([0x69, 0x6e, 0x76, 0x61, 0x6c, 0x69, 0x64, 0xff, 0x2e, 0x74, 0x73]);
    const line = Buffer.concat([
      Buffer.from(`100644 blob ${blob}\t`, "utf8"), badName, Buffer.from("\n"),
    ]);
    const tree = (await gitBuffer(root, ["mktree"], line)).toString("ascii").trim();
    const repo = await GitRepository.open(root);
    const entries = await repo.readTree(tree, config);
    expect(entries.some((entry) => entry.path.rawBase64 === badName.toString("base64"))).toBe(true);
  });

  it("sorts gitlinkPaths by raw pathname bytes, not Base64 text", async () => {
    const root = await fixture();
    const base = (await gitBuffer(root, ["rev-parse", "HEAD"])).toString("ascii").trim();
    const p80 = Buffer.from([0x80]);
    const pf0 = Buffer.from([0xf0]);
    const mk = (name: Buffer) => Buffer.concat([Buffer.from(`160000 commit ${base}\t`, "utf8"), name, Buffer.from("\n")]);
    // Deliberately write entries in reverse byte order.
    const tree = (await gitBuffer(root, ["mktree"], Buffer.concat([mk(pf0), mk(p80)]))).toString("ascii").trim();
    const commit = (await gitBuffer(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit-tree", tree], Buffer.from("gitlinks\n"))).toString("ascii").trim();
    await git(root, ["reset", "--hard", commit]);
    const repo = await GitRepository.open(root);
    const probe = await repo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: commit, effectiveBaseOid: commit, mergeBaseOids: [] },
      commit,
      config,
    );
    const expected = [p80, pf0].map((bytes) => bytes.toString("base64")).sort(
      (left, right) => Buffer.compare(Buffer.from(left, "base64"), Buffer.from(right, "base64")),
    );
    // Base64 of 0x80 starts with "g" while 0xf0 starts with "8", so string sorting would fail here.
    expect(expected).not.toEqual([...expected].sort());
    expect(probe.gitlinkPaths).toEqual(expected);
  });

  it("reports zero, one and multiple affected gitlinks with exact counts", async () => {
    const one = await fixture({ "one.ts": "one\n" });
    const emptyRepo = await GitRepository.open(one);
    const clean = await emptyRepo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: await (await git(one, ["rev-parse", "HEAD"])).trim(), effectiveBaseOid: await (await git(one, ["rev-parse", "HEAD"])).trim(), mergeBaseOids: [] },
      (await git(one, ["rev-parse", "HEAD"])).trim(),
      config,
    );
    expect(clean.status.gaps.some((gap) => gap.code === "submodule-unsupported")).toBe(false);

    const addNested = async (root: string, name: string) => {
      const nested = `${root}/${name}`;
      await fs.mkdir(nested, { recursive: true });
      await git(nested, ["init", "-q"]);
      await fs.writeFile(path.join(nested, "inner.txt"), "one\n");
      await git(nested, ["add", "."]);
      await git(nested, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "nested"]);
      return (await git(nested, ["rev-parse", "HEAD"])).trim();
    };
    const oneRoot = await fixture({ "one.ts": "one\n" });
    const oneOid = await addNested(oneRoot, "vendor/one");
    await git(oneRoot, ["update-index", "--add", "--cacheinfo", `160000,${oneOid},vendor/one`]);
    await git(oneRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "gitlink-one"]);
    await fs.writeFile(path.join(oneRoot, "vendor", "one", "inner.txt"), "dirty\n");
    const oneRepo = await GitRepository.open(oneRoot);
    const oneHead = (await git(oneRoot, ["rev-parse", "HEAD"])).trim();
    const oneProbe = await oneRepo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: oneHead, effectiveBaseOid: oneHead, mergeBaseOids: [] },
      oneHead,
      config,
    );
    expect(oneProbe.status.gaps.find((gap) => gap.code === "submodule-unsupported")?.count).toBe(1);

    const manyRoot = await fixture({ "many.ts": "many\n" });
    for (const name of ["vendor/one", "vendor/two"]) {
      const oid = await addNested(manyRoot, name);
      await git(manyRoot, ["update-index", "--add", "--cacheinfo", `160000,${oid},${name}`]);
    }
    await git(manyRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "gitlinks"]);
    for (const name of ["vendor/one", "vendor/two"]) {
      await fs.writeFile(path.join(manyRoot, name, "inner.txt"), "dirty\n");
    }
    const manyRepo = await GitRepository.open(manyRoot);
    const manyHead = (await git(manyRoot, ["rev-parse", "HEAD"])).trim();
    const manyProbe = await manyRepo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: manyHead, effectiveBaseOid: manyHead, mergeBaseOids: [] },
      manyHead,
      config,
    );
    expect(manyProbe.status.gaps.find((gap) => gap.code === "submodule-unsupported")?.count).toBe(2);
  }, 120_000);

  it("maps ambiguous merge bases to E_GIT_MERGE_BASE_AMBIGUOUS", async () => {
    const root = await fixture({ "r.ts": "root\n" });
    const main = (await git(root, ["branch", "--show-current"])).trim();
    await git(root, ["checkout", "-q", "-b", "side"]);
    await fs.writeFile(path.join(root, "s.ts"), "side\n");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "side"]);
    const s1 = (await git(root, ["rev-parse", "HEAD"])).trim();
    await git(root, ["checkout", "-q", main]);
    await fs.writeFile(path.join(root, "m.ts"), "main\n");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "main"]);
    await git(root, ["checkout", "-q", "side"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "merge", "-qm", "side-merge", main]);
    const sMerge = (await git(root, ["rev-parse", "HEAD"])).trim();
    await git(root, ["checkout", "-q", main]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "merge", "-qm", "main-merge", s1]);
    const mMerge = (await git(root, ["rev-parse", "HEAD"])).trim();
    const repo = await GitRepository.open(root);
    await expect(repo.resolveMergeBase(mMerge, sMerge)).rejects.toMatchObject({
      code: "E_GIT_MERGE_BASE_AMBIGUOUS",
    });
  });
});

describe("Stage 2 corrections — pathspec and executable hardening", () => {
  it("enforces drive-relative and nested Windows device names by platform", () => {
    expect(() => validatePathspec("C:relative/path", 4096)).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    if (process.platform === "win32") {
      expect(() => validatePathspec("a/b/CON.txt", 4096)).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
      expect(() => validatePathspec("dir\\COM3\\name.ts", 4096)).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
      expect(() => validatePathspec("LPT9\\out", 4096)).toThrow(
        expect.objectContaining({ code: "E_PATH_ESCAPE" }),
      );
      expect(validatePathspec("CONSOLE.ts", 4096)).toBe("CONSOLE.ts");
    } else {
      expect(validatePathspec("a/b/CON.txt", 4096)).toBe("a/b/CON.txt");
      expect(validatePathspec("dir/COM3/name.ts", 4096)).toBe("dir/COM3/name.ts");
      expect(validatePathspec("LPT9/out", 4096)).toBe("LPT9/out");
      expect(validatePathspec("CONSOLE.ts", 4096)).toBe("CONSOLE.ts");
    }
  });

  it("returns E_GIT_TIMEOUT when a verification child never closes", async () => {
    if (process.platform === "win32") return;
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, killed: false });
    const spawnImpl = (): ChildProcess => child;
    await expect(assertGitExecutable("git", spawnImpl, 20)).rejects.toMatchObject({
      code: "E_GIT_TIMEOUT",
    });
  });
});
