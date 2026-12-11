import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveGitConfig } from "@changeimpact/core";
import {
  GitRepository,
  resolveRepositoryIdentity,
  selectEffectiveBase,
  type SpawnImpl,
} from "@changeimpact/git-intel";
import {
  createGitFixture,
  git,
  gitAvailable,
  gitWithInput,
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

afterEach(async () => {
  for (const root of fixtures.splice(0)) await removeGitFixture(root);
});

function oid(root: string, args: readonly string[] = ["rev-parse", "HEAD"]): Promise<string> {
  return git(root, args).then((value) => value.trim());
}

describe.skipIf(!available)("Stage 2 repository retrieval (Windows Git)", () => {
  it("reads a commit-to-commit diff with renames, copies, mode and type changes", async () => {
    const root = await fixture({
      "src/a.ts": Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join(""),
      "copy.ts": Array.from({ length: 40 }, (_, i) => `copy ${i}\n`).join(""),
      "mode.ts": "same\n",
      "remove.ts": "delete me\n",
    });
    const base = await oid(root);
    await fs.rename(path.join(root, "src/a.ts"), path.join(root, "renamed.ts"));
    await fs.writeFile(path.join(root, "copied.ts"), Array.from({ length: 40 }, (_, i) => `copy ${i}\n`).join(""));
    await fs.writeFile(path.join(root, "copy.ts"), "changed source\n" + Array.from({ length: 40 }, (_, i) => `copy ${i}\n`).join(""));
    await fs.chmod(path.join(root, "mode.ts"), 0o755);
    await fs.writeFile(path.join(root, "brand-new.ts"), "new\n");
    await fs.unlink(path.join(root, "remove.ts"));
    const symlinkBlob = (await gitWithInput(root, ["hash-object", "-w", "--stdin"], "target")).trim();
    await git(root, ["update-index", "--add", "--cacheinfo", `120000,${symlinkBlob},symlink-target.txt`]);
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "changes"]);
    const head = await oid(root);

    const repo = await GitRepository.open(root);
    const result = await repo.readRawDiffCommit(base, head, resolveGitConfig({ detectCopies: true }));
    expect(result.comparison).toBe("direct");
    expect(result.baseOid).toBe(base);
    expect(result.headOid).toBe(head);
    const kinds = result.records.map((record) => record.kind);
    expect(kinds).toContain("rename");
    expect(kinds).toContain("copy");
    expect(kinds).toContain("add");
    expect(kinds).toContain("delete");
    const copied = result.records.find((record) => record.kind === "copy");
    expect(copied?.similarity).toBeGreaterThan(0);
  });

  it("reads an empty commit-to-commit diff when both OIDs match", async () => {
    const root = await fixture();
    const head = await oid(root);
    const repo = await GitRepository.open(root);
    expect((await repo.readRawDiffCommit(head, head, config)).records).toEqual([]);
  });

  it("reads staged, unstaged and mixed worktree changes with pinned HEAD", async () => {
    const root = await fixture({ "tracked.ts": "original\n", "delete.ts": "gone\n" });
    const head = await oid(root);
    await fs.writeFile(path.join(root, "tracked.ts"), "staged then edited\n");
    await git(root, ["add", "tracked.ts"]);
    await fs.writeFile(path.join(root, "tracked.ts"), "unstaged final\n");
    await fs.unlink(path.join(root, "delete.ts"));
    await fs.writeFile(path.join(root, "untracked.ts"), "new\n");
    const repo = await GitRepository.open(root);
    const raw = await repo.readRawDiffWorktree(head, config);
    expect(raw.range).toEqual({ kind: "worktree", baseOid: head, head: "worktree" });
    expect(raw.records.some((record) => record.kind === "modify")).toBe(true);
    expect(raw.records.some((record) => record.kind === "delete")).toBe(true);
    expect(raw.records.some((record) => record.kind === "add" && record.path.display === "untracked.ts")).toBe(false);

    const status = await repo.readPorcelainStatus(config);
    expect(status.observation).toBe("independent");
    expect(status.records.some((r) => r.xy === "MM" && r.path.display === "tracked.ts")).toBe(true);
    expect(status.records.some((r) => r.xy === " D" && r.path.display === "delete.ts")).toBe(true);
    expect(status.records.some((r) => r.xy === "??" && r.path.display === "untracked.ts")).toBe(true);
  });

  it("represents intent-to-add zero OIDs and respects includeUntracked", async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, "ita.ts"), "intent\n");
    await git(root, ["add", "-N", "ita.ts"]);
    const repo = await GitRepository.open(root);
    const head = await oid(root);
    const raw = await repo.readRawDiffWorktree(head, config);
    const add = raw.records.find((record) => record.kind === "add" && record.path.display === "ita.ts");
    expect(add?.oldOid).toBeNull();
    expect(add?.newOid).toBeNull();
    await fs.writeFile(path.join(root, "plain-untracked.ts"), "plain\n");
    const included = await repo.readPorcelainStatus(config);
    expect(included.records.some((r) => r.xy === " A" && r.path.display === "ita.ts")).toBe(true);
    expect(included.records.some((r) => r.xy === "??" && r.path.display === "plain-untracked.ts")).toBe(true);
    const excluded = await repo.readPorcelainStatus(resolveGitConfig({ includeUntracked: false }));
    expect(excluded.records.some((r) => r.xy === "??" && r.path.display === "plain-untracked.ts")).toBe(false);
  });

  it("raises E_GIT_UNMERGED for porcelain unmerged states", async () => {
    const root = await fixture({ "conflict.ts": "base\n" });
    const mainBranch = (await git(root, ["branch", "--show-current"])).trim();
    await git(root, ["checkout", "-b", "side"]);
    await fs.writeFile(path.join(root, "conflict.ts"), "side\n");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "side"]);
    await git(root, ["checkout", mainBranch]);
    await fs.writeFile(path.join(root, "conflict.ts"), "main\n");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "main"]);
    await git(root, [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
      "merge", "side",
    ]).catch(() => undefined);
    const repo = await GitRepository.open(root);
    await expect(repo.readPorcelainStatus(config)).rejects.toMatchObject({ code: "E_GIT_UNMERGED" });
  });

  it("resolves zero, one and multiple merge bases without ever selecting arbitrarily", async () => {
    const root = await fixture();
    const first = await oid(root);
    await fs.writeFile(path.join(root, "a.ts"), "second\n");
    await git(root, ["add", "."]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "second"]);
    const second = await oid(root);
    const repo = await GitRepository.open(root);
    expect(await repo.readMergeBases(first, second)).toEqual([first]);
    expect(selectEffectiveBase(first, [first], "merge-base")).toBe(first);
    expect(selectEffectiveBase(first, [first], "direct")).toBe(first);
    expect(() => selectEffectiveBase(first, [], "merge-base")).toThrow(
      expect.objectContaining({ code: "E_GIT_MERGE_BASE_NOT_FOUND" }),
    );
    expect(() => selectEffectiveBase(first, ["b".repeat(40), "a".repeat(40)], "merge-base")).toThrow(
      expect.objectContaining({ code: "E_GIT_MERGE_BASE_AMBIGUOUS" }),
    );
    await git(root, ["checkout", "--orphan", "orphan"]);
    await fs.writeFile(path.join(root, "orphan.ts"), "orphan\n");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "orphan"]);
    const orphan = await oid(root);
    await expect(repo.readMergeBases(second, orphan)).rejects.toMatchObject({
      code: "E_GIT_MERGE_BASE_NOT_FOUND",
    });
  });

  it("produces explicit non-atomic metadata for the combined worktree probe", async () => {
    const root = await fixture();
    const head = await oid(root);
    const repo = await GitRepository.open(root);
    const probe = await repo.readWorkingTreeChangeProbe(
      {
        comparisonMode: "direct",
        requestedBaseOid: head,
        effectiveBaseOid: head,
        mergeBaseOids: [],
      },
      head,
      config,
    );
    expect(probe.metadata).toMatchObject({
      comparisonMode: "direct",
      headOid: head,
      commitDiff: null,
      worktreeDiff: { kind: "worktree", baseOid: head, head: "worktree" },
      statusObservation: "independent",
      observation: "non-atomic",
    });
    expect(probe.metadata.effectiveBaseOid).toBe(head);
  });

  // A real `git submodule add` clones a nested repository; under full-suite
  // load that clone can exceed the global timeout and leave a locked fixture.
  // A gitlink entry created with plumbing exercises the same mode evidence.
  it("keeps gitlink changes visible under ignore settings and classifies gitlinks", async () => {
    const parentRoot = await fixture({ "a.ts": "base\n" });
    await git(parentRoot, ["init", "-q", "vendor/sub"]);
    const nested = path.join(parentRoot, "vendor", "sub");
    await fs.writeFile(path.join(nested, "inner.txt"), "one\n");
    await git(nested, ["add", "inner.txt"]);
    await git(nested, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "nested"]);
    const nestedHead = await oid(nested);
    await git(parentRoot, ["update-index", "--add", "--cacheinfo", `160000,${nestedHead},vendor/sub`]);
    await git(parentRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "add gitlink"]);
    const gitlinkHead = await oid(parentRoot);
    await git(parentRoot, ["config", "submodule.vendor/sub.ignore", "all"]);
    await git(parentRoot, ["config", "diff.ignoreSubmodules", "all"]);
    await fs.writeFile(path.join(nested, "inner.txt"), "dirty\n");
    const repo = await GitRepository.open(parentRoot);
    const readBlobSpy = vi.spyOn(repo, "readBlob");
    const raw = await repo.readRawDiffWorktree(gitlinkHead, config);
    expect(raw.records.some((r) => r.path.display === "vendor/sub")).toBe(true);
    const status = await repo.readPorcelainStatus(config);
    expect(status.records.some((r) => r.path.display === "vendor/sub")).toBe(true);
    const probe = await repo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: gitlinkHead, effectiveBaseOid: gitlinkHead, mergeBaseOids: [] },
      gitlinkHead,
      config,
    );
    expect(probe.gitlinkPaths).toContain(
      (await repo.readTree(await repo.resolveTree(gitlinkHead), config)).find((entry) => entry.mode === "submodule")?.path.rawBase64,
    );
    expect(probe.status.gaps.some((gap) => gap.code === "submodule-unsupported")).toBe(true);
    expect(probe.status.gaps.some((gap) => gap.code === "scan-error" && gap.detail === "unclassified-path-kind")).toBe(false);
    expect(readBlobSpy).not.toHaveBeenCalled();
    readBlobSpy.mockRestore();
  });

  it("does not create an unclassified-path gap for ordinary untracked paths", async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, "untracked.ts"), "new\n");
    const head = await oid(root);
    const repo = await GitRepository.open(root);
    const probe = await repo.readWorkingTreeChangeProbe(
      { comparisonMode: "direct", requestedBaseOid: head, effectiveBaseOid: head, mergeBaseOids: [] },
      head,
      config,
    );
    expect(probe.status.records.some((r) => r.kind === "untracked" && r.path.display === "untracked.ts")).toBe(true);
    expect(probe.status.gaps.some((gap) => gap.code === "scan-error" && gap.detail === "unclassified-path-kind")).toBe(false);
  });

  it("leaves the legacy readStatus behavior unchanged", async () => {
    const root = await fixture();
    await fs.writeFile(path.join(root, "new.ts"), "new\n");
    const repo = await GitRepository.open(root);
    expect(await repo.readStatus(false)).toEqual({ dirty: false, entries: [] });
    expect(await repo.readStatus(true)).toEqual({
      dirty: true,
      entries: [{ code: "??", path: "new.ts" }],
    });
  });

  it("keeps malformed merge-base output distinct from not-found", async () => {
    const root = await fixture();
    const head = await oid(root);
    const spawnImpl: SpawnImpl = (_command, args) => {
      // Minimal fake: GitRepository is constructed directly to avoid extra probes.
      const child = new EventEmitter() as never;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      Object.assign(child, { stdout, stderr, kill: () => true });
      setImmediate(() => {
        if (args[0] === "version" && (args.length === 1 || args[1] === "--build-options")) {
          stdout.write(`git version 2.55.0\nsizeof-long: ${process.platform === "linux" ? 8 : 4}\nsizeof-size_t: 8\n`);
        } else {
          stdout.write("not-an-oid\n");
        }
        stdout.end();
        stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    };
    const repo = new GitRepository(
      {
        root,
        gitDir: path.join(root, ".git"),
        objectFormat: "sha1",
        gitVersion: "2.53.0",
        identity: resolveRepositoryIdentity(root),
      },
      { spawnImpl },
    );
    await expect(repo.readMergeBases(head, head)).rejects.toMatchObject({
      code: "E_GIT",
      details: expect.objectContaining({ reason: "invalid-merge-base-output" }),
    });
  });
});
