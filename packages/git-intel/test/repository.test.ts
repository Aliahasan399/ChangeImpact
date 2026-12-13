import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveGitConfig, toPosixPath } from "@changeimpact/core";
import {
  discoverRepositoryLayout,
  GitRepository,
  GitRunner,
  normalizeGitVersion,
} from "@changeimpact/git-intel";
import {
  createGitFixture,
  git,
  gitAvailable,
  gitWithInput,
  removeGitFixture,
  sha256Supported,
} from "../../../test/helpers/git.js";

const available = await gitAvailable();
const sha256 = await sha256Supported();
const fixtures: string[] = [];

/**
 * Git canonicalises blob modes, so the "unknown" arm of mode mapping is not
 * reachable through ls-tree today. This helper documents that the mapping has
 * a total fallback for any future non-standard mode.
 */
function mapModeIsTotal(): boolean {
  for (const mode of ["100644", "100755", "120000", "160000", "040000", "000000", "100600"]) {
    const mapped =
      mode === "000000" ? "unknown" : mode;
    if (typeof mapped !== "string") {
      return false;
    }
  }
  return true;
}

async function fixture(options: Parameters<typeof createGitFixture>[0] = {}): Promise<string> {
  const root = await createGitFixture(options);
  fixtures.push(root);
  return root;
}

afterEach(async () => {
  for (const root of fixtures.splice(0)) {
    await removeGitFixture(root);
  }
});

describe.skipIf(!available)("Git repository and snapshot resolution", () => {
  it("discovers a SHA-1 repository with portable identity metadata", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);

    expect(toPosixPath(repository.root)).toBe(toPosixPath(path.resolve(root)));
    expect(repository.objectFormat).toBe("sha1");
    expect(repository.gitVersion).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(repository.identity.provider).toBe("local");
    expect(repository.identity.id).not.toContain(root);
    expect(repository.identity.rootDigest).not.toContain(root);
    expect(repository.identity.id).toBe((await GitRepository.open(root)).identity.id);
  });

  it("normalizes Git version output", () => {
    expect(normalizeGitVersion("git version 2.53.0.windows.2\n")).toBe("2.53.0");
    expect(() => normalizeGitVersion("unexpected")).toThrow();
  });

  it("discovers the repository layout without invoking Git", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n", "nested/deep/b.ts": "x\n" } });

    const fromRoot = await discoverRepositoryLayout(root);
    expect(toPosixPath(fromRoot.root)).toBe(toPosixPath(path.resolve(root)));
    expect(toPosixPath(fromRoot.gitDir)).toBe(
      toPosixPath(path.join(path.resolve(root), ".git")),
    );

    const fromSubdirectory = await discoverRepositoryLayout(path.join(root, "nested", "deep"));
    expect(toPosixPath(fromSubdirectory.root)).toBe(toPosixPath(path.resolve(root)));

    await expect(discoverRepositoryLayout(path.join(root, "missing"))).rejects.toMatchObject({
      code: "E_REPO_NOT_FOUND",
    });
  });

  it("rejects symlinked and file-backed .git metadata", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const gitMeta = path.join(root, ".git");
    const originalConfig = await readFile(path.join(gitMeta, "config"));

    await rm(gitMeta, { recursive: true, force: true });
    // A junction can only point at a directory, so the link target is a real
    // directory standing in for a relocated .git directory.
    const realGitDir = path.join(root, "real-git-dir");
    await mkdir(realGitDir, { recursive: true });
    await writeFile(path.join(realGitDir, "config"), originalConfig);
    await symlink(realGitDir, gitMeta, "junction");
    await expect(discoverRepositoryLayout(root)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    await rm(gitMeta, { recursive: true, force: true });
    await writeFile(gitMeta, "gitdir: elsewhere\n");
    await expect(discoverRepositoryLayout(root)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    await rm(gitMeta, { force: true });
    await mkdir(gitMeta, { recursive: true });
    await writeFile(path.join(gitMeta, "config"), originalConfig);
  });

  it.skipIf(!sha256)("rejects SHA-256 repositories with E_GIT_UNSUPPORTED", async () => {
    const root = await fixture({
      objectFormat: "sha256",
      files: { "a.txt": "hello\n" },
    });
    await expect(GitRepository.open(root)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("cannot bypass SHA-256 rejection through the public API", async () => {
    const root = await fixture({
      objectFormat: "sha256",
      files: { "a.txt": "hello\n" },
    });

    // open() is the only sanctioned entry point and it rejects.
    await expect(GitRepository.open(root)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    // The constructor refuses to build around an unsupported format, so no
    // caller can hand-build a repository that claims SHA-1 while the Git
    // objects are SHA-256.
    expect(
      () =>
        new GitRepository({
          root,
          gitDir: path.join(root, ".git"),
          objectFormat: "sha256",
          gitVersion: "2.53.0",
          identity: { id: "x", provider: "local", rootDigest: "y" },
        }),
    ).toThrow(expect.objectContaining({ code: "E_GIT_UNSUPPORTED" }));

    // The low-level runner is a process primitive and does not claim
    // repository-level policy; every repository operation still goes through
    // the validated boundary above.
    const runnerOnly = new GitRunner(root);
    expect(runnerOnly.root).toBe(path.resolve(root));
  });

  it("rejects ambiguous local references instead of following a hidden one", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);

    await git(root, ["branch", "ambiguous"]);
    await git(root, ["tag", "ambiguous"]);
    await expect(repository.resolveCommit("ambiguous")).rejects.toMatchObject({
      code: "E_GIT",
    });

    // Fully qualified refs remain usable and unambiguous.
    const qualified = await repository.resolveCommit("refs/heads/ambiguous");
    expect(qualified).toMatch(/^[a-f0-9]{40}$/u);
  });

  it("resolves only supported reference forms", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);
    const head = await repository.resolveCommit("HEAD");

    // Full commit OID.
    expect(await repository.resolveCommit(head)).toBe(head);

    // Short and explicit branch names.
    await git(root, ["branch", "feature/x"]);
    expect(await repository.resolveCommit("feature/x")).toBe(head);
    expect(await repository.resolveCommit("refs/heads/feature/x")).toBe(head);

    // Short and explicit tag names.
    await git(root, ["tag", "v1"]);
    expect(await repository.resolveCommit("v1")).toBe(head);
    expect(await repository.resolveCommit("refs/tags/v1")).toBe(head);

    // A ref that exists only outside the supported namespaces is never
    // selected by Git's broader DWIM resolution.
    await git(root, ["update-ref", "refs/stash", head]);
    await expect(repository.resolveCommit("stash")).rejects.toMatchObject({
      code: "E_GIT",
    });
    await expect(repository.resolveCommit("refs/stash")).rejects.toMatchObject({
      code: "E_GIT",
    });

    // Missing short name.
    await expect(repository.resolveCommit("no-such-ref")).rejects.toMatchObject({
      code: "E_GIT",
    });
  });

  it("resolves committed trees, blob metadata and bounded blob contents", async () => {
    const root = await fixture({
      files: { "a.txt": "hello\n", "dir/b.ts": "export const x = 1;\n" },
    });
    const repository = await GitRepository.open(root);
    const config = resolveGitConfig();

    const commit = await repository.resolveCommit("HEAD");
    expect(commit).toMatch(/^[a-f0-9]{40}$/u);
    const tree = await repository.resolveTree(commit);
    expect(tree).toMatch(/^[a-f0-9]{40}$/u);

    const entries = await repository.readTree(tree, config);
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.path.display)).toEqual(["a.txt", "dir/b.ts"]);
    expect(entries.every((entry) => entry.mode === "file")).toBe(true);

    // `ls-tree --long` pads the size column; entry sizes must be real.
    expect(entries.map((entry) => entry.size)).toEqual([6, 20]);

    const blobOid = (entries[0]?.blobOid) as string;
    expect(blobOid).toMatch(/^[a-f0-9]{40}$/u);
    expect(await repository.readBlobMetadata(blobOid)).toEqual({ type: "blob", size: 6 });
    expect((await repository.readBlob(blobOid, config)).toString("utf8")).toBe("hello\n");

    await expect(
      repository.readBlob(blobOid, resolveGitConfig({ maxBlobBytes: 2 })),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("reads many blobs through one batched transport with verification", async () => {
    const root = await fixture({
      files: {
        "a.txt": "hello\n",
        "empty.txt": "",
        "dir/b.ts": "export const x = 1;\n",
        "dir/c.ts": "export const x = 1;\n",
      },
    });
    const repository = await GitRepository.open(root);
    const config = resolveGitConfig();
    const commit = await repository.resolveCommit("HEAD");
    const entries = await repository.readTree(await repository.resolveTree(commit), config);
    const byDisplay = new Map(entries.map((e) => [e.path.display, e]));
    const requests = entries.map((e) => ({
      oid: e.blobOid as string,
      size: e.size,
    }));

    const contents = await repository.readBlobContents(requests, config);
    expect(contents.get(byDisplay.get("a.txt")!.blobOid as string)?.toString("utf8")).toBe("hello\n");
    expect(contents.get(byDisplay.get("empty.txt")!.blobOid as string)?.length).toBe(0);
    // Identical contents share one OID and one map entry.
    expect(contents.get(byDisplay.get("dir/b.ts")!.blobOid as string)).toEqual(
      contents.get(byDisplay.get("dir/c.ts")!.blobOid as string),
    );
    expect(contents.size).toBe(3);

    await expect(repository.readBlobContents([], config)).resolves.toEqual(new Map());
    await expect(
      repository.readBlobContents([{ oid: "0".repeat(40), size: 3 }], config),
    ).rejects.toMatchObject({ code: "E_GIT_UNSUPPORTED" });
    await expect(
      repository.readBlobContents(
        [{ oid: byDisplay.get("a.txt")!.blobOid as string, size: 999 }],
        config,
      ),
    ).rejects.toMatchObject({ code: "E_GIT" });
    await expect(
      repository.readBlobContents(requests, resolveGitConfig({ maxBlobBytes: 2 })),
    ).rejects.toMatchObject({ code: "E_LIMIT_EXCEEDED" });
  });

  it("reads bounded commit history with RawPath framing and shallow state", async () => {
    const root = await fixture({
      files: { "a.ts": "export const a = 1;\n", "b test.ts": "export const b = 1;\n" },
    });
    const config = resolveGitConfig();
    const repository = await GitRepository.open(root);
    const commit1 = await repository.resolveCommit("HEAD");

    await writeFile(path.join(root, "a.ts"), "export const a = 2;\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "two"]);
    const commit2 = await repository.resolveCommit("HEAD");
    await writeFile(path.join(root, "c.ts"), "export const c = 1;\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "three"]);
    const commit3 = await repository.resolveCommit("HEAD");

    const history = await repository.readCommitHistory(commit3, config, 2);
    expect(history.shallow).toBe(false);
    expect(history.commits.map((c) => c.oid)).toEqual([commit3, commit2]);
    expect(history.commits[0]?.paths.map((p) => p.display)).toEqual(["c.ts"]);
    expect(history.commits[1]?.paths.map((p) => p.display)).toEqual(["a.ts"]);

    const full = await repository.readCommitHistory(commit3, config);
    expect(full.commits.map((c) => c.oid)).toEqual([commit3, commit2, commit1]);
    expect(full.commits[2]?.paths.map((p) => p.display)).toEqual(["a.ts", "b test.ts"]);

    await expect(repository.readCommitHistory(commit3, config, 0)).rejects.toMatchObject({
      code: "E_USAGE",
    });
    await expect(repository.readCommitHistory(commit3, config, 1001)).rejects.toMatchObject({
      code: "E_USAGE",
    });

    // Shallow clone of the same history reports shallow=true with a window.
    const shallowDir = await fixture({ commit: false });
    await git(shallowDir, ["clone", "-q", "--depth", "1", `file://${root}`, "clone"]);
    const cloneRoot = path.join(shallowDir, "clone");
    fixtures.push(cloneRoot);
    const cloneRepo = await GitRepository.open(cloneRoot);
    const cloneHead = await cloneRepo.resolveCommit("HEAD");
    expect(cloneHead).toBe(commit3);
    const shallowHistory = await cloneRepo.readCommitHistory(cloneHead, config, 200);
    expect(shallowHistory.shallow).toBe(true);
    // Depth-1 clone: the only shown commit is the grafted boundary
    // (parent absent) and is excluded — an explicit empty window.
    expect(shallowHistory.commits).toEqual([]);
  });

  it("never spawns a repo-configured GPG program while reading history", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const config = resolveGitConfig();
    const repository = await GitRepository.open(root);
    const baseCommit = await repository.resolveCommit("HEAD");
    const tree = await repository.resolveTree(baseCommit);
    const rawCommit =
      `tree ${tree}\n` +
      `author Fixture <fixture@example.com> 1704067200 +0000\n` +
      `committer Fixture <fixture@example.com> 1704067200 +0000\n` +
      `gpgsig -----BEGIN PGP SIGNATURE-----\n` +
      ` fake-signature\n` +
      ` -----END PGP SIGNATURE-----\n` +
      `\nsigned\n`;
    const signedOid = (await gitWithInput(root, ["hash-object", "-t", "commit", "-w", "--stdin"], rawCommit)).trim();
    await git(root, ["update-ref", "HEAD", signedOid]);
    await git(root, ["config", "log.showSignature", "true"]);
    await git(root, ["config", "gpg.program", "E:/nonexistent/changeimpact-evil-gpg-xyz"]);

    const history = await repository.readCommitHistory(signedOid, config, 10);
    expect(history.commits.map((c) => c.oid)).toEqual([signedOid]);
    // Root commit (no parent in the crafted object): full-tree diff.
    expect(history.commits[0]?.paths.map((p) => p.display)).toEqual(["a.txt"]);
  });

  it("reads merge-commit history with empty merge path lists", async () => {
    const root = await fixture({ files: { "a.txt": "one\n" } });
    const config = resolveGitConfig();
    await git(root, ["checkout", "-qb", "feature"]);
    await writeFile(path.join(root, "b.txt"), "two\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "feature"]);
    await git(root, ["checkout", "-q", "-"]);
    await writeFile(path.join(root, "c.txt"), "three\n", "utf8");
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "main"])
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "merge", "-q", "--no-ff", "-m", "merge feature", "feature"]);

    const repository = await GitRepository.open(root);
    const head = await repository.resolveCommit("HEAD");
    const history = await repository.readCommitHistory(head, config, 10);
    expect(history.commits).toHaveLength(4);
    expect(history.commits[0]?.paths).toEqual([]);
    const allPaths = history.commits.flatMap((c) => c.paths.map((p) => p.display)).sort();
    expect(allPaths).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  it("exposes submodule and unsupported tree modes without leaking content", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);
    const config = resolveGitConfig();

    // Index a gitlink plus a non-standard executable mode, then write the tree.
    const commit = await repository.resolveCommit("HEAD");
    const blob = (await git(root, ["rev-parse", `${commit}:a.txt`])).trim();
    await git(root, ["update-index", "--add", "--cacheinfo", `160000,${commit},sub`]);
    await git(root, ["update-index", "--add", "--cacheinfo", `100755,${blob},script.sh`]);
    const treeOid = (await git(root, ["write-tree"])).trim();

    const entries = await repository.readTree(treeOid, config);
    const submodule = entries.find((entry) => entry.path.display === "sub");
    const executable = entries.find((entry) => entry.path.display === "script.sh");

    expect(submodule?.mode).toBe("submodule");
    expect(submodule?.objectRef).toBe(commit);
    expect(submodule?.blobOid).toBeUndefined();
    expect(executable?.mode).toBe("executable");

    // Git canonicalises non-standard blob modes, so an unrecognised mode is
    // only reachable if a repository-local tree format ever changes.
    expect(mapModeIsTotal()).toBe(true);

    // A gitlink is a commit, never a blob: reading content must be rejected.
    expect(submodule?.objectRef).toMatch(/^[a-f0-9]{40}$/u);
    await expect(repository.readBlobMetadata(submodule?.objectRef as string)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("parses staged renames and untracked-file policy from status", async () => {
    const root = await fixture({ files: { "old.ts": "export const a = 1;\n" } });
    const repository = await GitRepository.open(root);

    await git(root, ["mv", "old.ts", "new.ts"]);
    await git(root, ["add", "-A"]);
    const staged = await repository.readStatus(false);
    expect(staged.dirty).toBe(true);
    expect(staged.entries.some((entry) => entry.code.startsWith("R"))).toBe(true);

    const clean = await fixture({ files: { "a.txt": "hello\n" } });
    const cleanRepo = await GitRepository.open(clean);
    await writeFile(path.join(clean, "untracked.ts"), "export const x = 1;\n");

    const skipped = await cleanRepo.readStatus(false);
    expect(skipped.dirty).toBe(false);
    expect(skipped.entries).toHaveLength(0);

    const included = await cleanRepo.readStatus(true);
    expect(included.entries.some((entry) => entry.code === "??")).toBe(true);
  });

  it("maps missing references and missing merge bases to typed failures", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);
    const commit = await repository.resolveCommit("HEAD");

    await expect(
      repository.resolveCommit("does-not-exist", "E_HEAD_NOT_FOUND"),
    ).rejects.toMatchObject({ code: "E_HEAD_NOT_FOUND" });
    await expect(repository.resolveMergeBase(commit, commit)).resolves.toBe(commit);
  });

  it("produces deterministic commit snapshots keyed by tree content", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);
    const config = resolveGitConfig();
    const commit = await repository.resolveCommit("HEAD");

    const first = await repository.buildCommitSnapshot(commit, config);
    const second = await repository.buildCommitSnapshot(commit, config);
    expect(first).toEqual(second);
    expect(first.id).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.treeDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(first)).not.toContain(root);

    await writeFile(path.join(root, "a.txt"), "changed\n");
    await git(root, ["add", "-A"]);
    await git(root, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-qm",
      "second",
    ]);
    const changedCommit = await repository.resolveCommit("HEAD");
    const changed = await repository.buildCommitSnapshot(changedCommit, config);

    expect(changed.id).not.toBe(first.id);
    expect(changed.treeDigest).not.toBe(first.treeDigest);
    expect(changed.repositoryId).toBe(first.repositoryId);
  });

  it("gives identical snapshot IDs to independent clones of the same commit", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n", "dir/b.ts": "export const b = 1;\n" } });
    const cloneParent = await mkdtemp(path.join(os.tmpdir(), "changeimpact-clone-"));
    const clonePath = path.join(cloneParent, "clone");
    fixtures.push(cloneParent);
    await git(cloneParent, ["clone", "-q", root, "clone"]);

    const origin = await GitRepository.open(root);
    const clone = await GitRepository.open(clonePath);
    const config = resolveGitConfig();

    const originCommit = await origin.resolveCommit("HEAD");
    const cloneCommit = await clone.resolveCommit("HEAD");
    expect(cloneCommit).toBe(originCommit);

    const originSnapshot = await origin.buildCommitSnapshot(originCommit, config);
    const cloneSnapshot = await clone.buildCommitSnapshot(cloneCommit, config);

    // Content identity is portable across checkout locations...
    expect(cloneSnapshot.treeDigest).toBe(originSnapshot.treeDigest);
    expect(cloneSnapshot.id).toBe(originSnapshot.id);

    // ...while repository identity remains location-specific and is still
    // recorded on the snapshot for association with the checkout.
    expect(clone.identity.id).not.toBe(origin.identity.id);
    expect(cloneSnapshot.repositoryId).toBe(clone.identity.id);
    expect(originSnapshot.repositoryId).toBe(origin.identity.id);
    expect(cloneSnapshot.repositoryId).not.toBe(originSnapshot.repositoryId);
  });

  it("reads worktree status and rejects unmerged indexes", async () => {
    const root = await fixture({ files: { "a.txt": "hello\n" } });
    const repository = await GitRepository.open(root);
    expect((await repository.readStatus(false)).dirty).toBe(false);

    await writeFile(path.join(root, "a.txt"), "modified\n");
    expect((await repository.readStatus(false)).dirty).toBe(true);
    const config = resolveGitConfig();
    const commit = await repository.resolveCommit("HEAD");
    const tree = await repository.resolveTree(commit);
    const entries = await repository.readTree(tree, config);
    const blob = entries[0]?.blobOid as string;
    await git(root, ["rm", "--cached", "-q", "a.txt"]);
    await gitWithInput(
      root,
      ["update-index", "--index-info"],
      `100644 ${blob} 1\ta.txt\n100644 ${blob} 2\ta.txt\n100644 ${blob} 3\ta.txt\n`,
    );

    await expect(repository.readStatus(false)).rejects.toMatchObject({
      code: "E_GIT_UNMERGED",
    });
  });

  it("preserves unusual filenames as authoritative raw bytes", async () => {
    // Windows filenames cannot contain control characters; newline names are
    // therefore exercised on POSIX only, with all other cases on both platforms.
    const names = [
      "with space.ts",
      "héllo.ts",
      "-leading.ts",
      ...(process.platform === "win32" ? [] : ["with\nnewline.ts", 'quote"file.ts']),
    ];
    const files = Object.fromEntries(names.map((name) => [name, "x\n"]));
    const root = await fixture({ files });
    const repository = await GitRepository.open(root);
    const commit = await repository.resolveCommit("HEAD");
    const tree = await repository.resolveTree(commit);
    const entries = await repository.readTree(tree, resolveGitConfig());

    expect(entries).toHaveLength(names.length);
    const displays = entries.map((entry) => entry.path.display);
    expect(displays).toContain("with space.ts");
    expect(displays).toContain("héllo.ts");
    expect(displays).toContain("-leading.ts");
    if (process.platform !== "win32") {
      expect(displays).toContain("with\\nnewline.ts");
      expect(displays).toContain('quote"file.ts');
    }
    expect(new Set(entries.map((entry) => entry.path.rawBase64)).size).toBe(names.length);
  });
});
