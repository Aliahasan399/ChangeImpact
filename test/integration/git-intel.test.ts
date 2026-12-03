import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveGitConfig } from "@changeimpact/core";
import {
  encodeRawPath,
  GitRepository,
  validateRef,
} from "@changeimpact/git-intel";
import {
  createGitFixture,
  git,
  gitAvailable,
  removeGitFixture,
} from "../helpers/git.js";

const available = await gitAvailable();
const fixtures: string[] = [];

async function fixture(): Promise<string> {
  const root = await createGitFixture({
    files: {
      "src/a.ts": "export const a = 1;\n",
      "src/with space.ts": "export const space = 2;\n",
      "link-target.ts": "export const target = 3;\n",
    },
  });
  fixtures.push(root);
  return root;
}

afterEach(async () => {
  for (const root of fixtures.splice(0)) {
    await removeGitFixture(root);
  }
});

describe.skipIf(!available)("ADR-019 adversarial Git matrix", () => {
  it("never executes repository-controlled programs from config, hooks, filters or pager", async () => {
    const root = await fixture();
    const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
    const script = path.join(root, ".marker.mjs");
    await writeFile(
      script,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], "executed");\n',
    );

    const markers = {
      external: path.join(root, "marker-external"),
      pager: path.join(root, "marker-pager"),
      fsmonitor: path.join(root, "marker-fsmonitor"),
      smudge: path.join(root, "marker-smudge"),
      clean: path.join(root, "marker-clean"),
      hook: path.join(root, "marker-hook"),
    };
    const command = (marker: string): string =>
      `"${process.execPath}" "${script}" "${marker}"`;

    await git(root, ["config", "diff.external", command(markers.external)]);
    await git(root, ["config", "core.pager", command(markers.pager)]);
    await git(root, ["config", "core.fsmonitor", command(markers.fsmonitor)]);
    await git(root, ["config", "filter.evil.smudge", command(markers.smudge)]);
    await git(root, ["config", "filter.evil.clean", command(markers.clean)]);
    await writeFile(path.join(root, ".gitattributes"), "*.ts filter=evil\n");

    const hooksDir = path.join(gitDir, "hooks");
    await mkdir(hooksDir, { recursive: true });
    for (const name of ["pre-commit", "post-checkout", "post-index-change", "fsmonitor-watchman"]) {
      await writeFile(
        path.join(hooksDir, name),
        `#!/bin/sh\n${command(markers.hook)}\n`,
      );
    }
    await git(root, ["config", "core.hooksPath", hooksDir]);

    const previousDiff = process.env.GIT_EXTERNAL_DIFF;
    const previousDir = process.env.GIT_DIR;
    const previousTrace = process.env.GIT_TRACE_SETUP;
    process.env.GIT_EXTERNAL_DIFF = command(markers.external);
    process.env.GIT_DIR = path.join(root, ".git-does-not-exist");
    process.env.GIT_TRACE_SETUP = "1";
    try {
      const repository = await GitRepository.open(root);
      const commit = await repository.resolveCommit("HEAD");
      const tree = await repository.resolveTree(commit);
      const config = resolveGitConfig();
      const entries = await repository.readTree(tree, config);
      for (const entry of entries) {
        if (entry.blobOid !== undefined) {
          await repository.readBlob(entry.blobOid, config);
        }
      }
      await repository.readStatus(true);
      await repository.buildCommitSnapshot(commit, config);
    } finally {
      if (previousDiff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
      else process.env.GIT_EXTERNAL_DIFF = previousDiff;
      if (previousDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousDir;
      if (previousTrace === undefined) delete process.env.GIT_TRACE_SETUP;
      else process.env.GIT_TRACE_SETUP = previousTrace;
    }

    for (const [kind, marker] of Object.entries(markers)) {
      expect(existsSync(marker), `${kind} marker was executed`).toBe(false);
    }
  });

  it("rejects hostile refs and path escape attempts at the API boundary", async () => {
    const root = await fixture();
    const repository = await GitRepository.open(root);

    for (const ref of [
      "--exec=evil",
      "HEAD with space",
      "HEAD\u0000suffix",
      "HEAD..other",
      "HEAD@{1}",
      "HEAD:src/a.ts",
    ]) {
      expect(() => validateRef(ref)).toThrow();
      await expect(repository.resolveCommit(ref)).rejects.toMatchObject({
        code: "E_USAGE",
      });
    }

    expect(() => encodeRawPath(Buffer.from("../../outside"))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
    expect(() => encodeRawPath(Buffer.from([0x2f, 0x65, 0x74, 0x63]))).toThrow(
      expect.objectContaining({ code: "E_PATH_ESCAPE" }),
    );
  });

  it("does not follow worktree symlinks or reparse points during tree inspection", async () => {
    const root = await fixture();
    const outside = await createGitFixture({ files: { "outside.ts": "export const x = 9;\n" } });
    fixtures.push(outside);

    let linked = false;
    try {
      await symlink(outside, path.join(root, "escape-link"), "junction");
      linked = true;
    } catch {
      try {
        await symlink(outside, path.join(root, "escape-link"), "dir");
        linked = true;
      } catch {
        // Privilege-restricted on this host; the tree-only read still applies.
      }
    }

    const repository = await GitRepository.open(root);
    const commit = await repository.resolveCommit("HEAD");
    const tree = await repository.resolveTree(commit);
    const entries = await repository.readTree(tree, resolveGitConfig());
    const displays = entries.map((entry) => entry.path.display);

    expect(displays).not.toContain("escape-link");
    expect(displays.every((display) => !display.includes(os.tmpdir()))).toBe(true);
    if (linked) {
      expect(existsSync(path.join(root, "escape-link"))).toBe(true);
    }
  });

  it("fails with a typed error for malformed repository metadata", async () => {
    const root = await fixture();
    const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
    await writeFile(path.join(gitDir, "HEAD"), "not-a-valid-ref\n");
    await expect(async () => {
      const repository = await GitRepository.open(root);
      await repository.resolveCommit("HEAD");
    }).rejects.toMatchObject({ code: "E_GIT" });
  });
});
