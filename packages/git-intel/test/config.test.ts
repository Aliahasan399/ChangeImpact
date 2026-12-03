import { symlink, mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitConfigNeutralizationArgs } from "@changeimpact/git-intel";

const temp: string[] = [];

async function tempGitDir(files: Record<string, string>): Promise<string> {
  const gitDir = await mkdtemp(path.join(os.tmpdir(), "changeimpact-cfg-"));
  temp.push(gitDir);
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(gitDir, name), content);
  }
  return gitDir;
}

afterEach(async () => {
  while (temp.length > 0) {
    const dir = temp.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Git config neutralization (ADR-024 layer 2)", () => {
  it("neutralizes every executable filter and diff driver key", async () => {
    const gitDir = await tempGitDir({
      config: [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tbare = false",
        "[diff]",
        '\texternal = "evil"',
        '[diff "driver one"]',
        "\tcommand = evil",
        "\ttextconv = evil",
        '[filter "clean-evil"]',
        "\tclean = evil",
        '\tsmudge = "evil"',
        "[filter \"process-evil\"]",
        "\tprocess = evil",
      ].join("\n"),
    });

    expect(await gitConfigNeutralizationArgs(gitDir)).toEqual([
      "-c",
      "diff.driver one.command=",
      "-c",
      "diff.driver one.textconv=",
      "-c",
      "diff.external=",
      "-c",
      "filter.clean-evil.clean=",
      "-c",
      "filter.clean-evil.smudge=",
      "-c",
      "filter.process-evil.process=",
    ]);
  });

  it("also neutralizes keys declared in config.worktree", async () => {
    const gitDir = await tempGitDir({
      config: "[core]\n\tbare = false",
      "config.worktree": '[diff "wt"]\n\tcommand = evil',
    });

    expect(await gitConfigNeutralizationArgs(gitDir)).toEqual([
      "-c",
      "diff.wt.command=",
    ]);
  });

  it("returns no overrides when no config exists", async () => {
    const gitDir = await tempGitDir({});
    expect(await gitConfigNeutralizationArgs(gitDir)).toEqual([]);
  });

  it("ignores comments, blank lines and keys outside sections", async () => {
    const gitDir = await tempGitDir({
      config: ["# comment", "; comment", "", "orphan = value", "[core]", "\tbare = false"].join("\n"),
    });
    expect(await gitConfigNeutralizationArgs(gitDir)).toEqual([]);
  });

  it("rejects config includes that can pull in attacker files", async () => {
    for (const section of ["[include]", "[includeIf \"gitdir:./\"]"]) {
      const gitDir = await tempGitDir({
        config: [section, "\tpath = ../evil"].join("\n"),
      });
      await expect(gitConfigNeutralizationArgs(gitDir)).rejects.toMatchObject({
        code: "E_GIT_UNSUPPORTED",
      });
    }
  });

  it("rejects working-tree redirects and bare repositories", async () => {
    const worktree = await tempGitDir({
      config: ["[core]", "\tworktree = ../elsewhere"].join("\n"),
    });
    await expect(gitConfigNeutralizationArgs(worktree)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    const bare = await tempGitDir({
      config: ["[core]", "\tbare = TRUE"].join("\n"),
    });
    await expect(gitConfigNeutralizationArgs(bare)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("rejects driver sections and driver names that escape the safe character set", async () => {
    const numbered = await tempGitDir({ config: "[filter 1bad]\n\tclean = evil" });
    await expect(gitConfigNeutralizationArgs(numbered)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    const badName = await tempGitDir({ config: '[filter "bad;name"]\n\tclean = evil' });
    await expect(gitConfigNeutralizationArgs(badName)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });

  it("rejects non-regular config metadata including reparse points", async () => {
    const dirBacked = await tempGitDir({});
    await mkdir(path.join(dirBacked, "config"), { recursive: true });
    await expect(gitConfigNeutralizationArgs(dirBacked)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });

    // A reparse-pointed .git/config must be rejected. A junction can only point
    // at a directory, so the link target has to be a real directory.
    const gitDir = await tempGitDir({});
    const linkTarget = path.join(gitDir, "real-config-dir");
    await mkdir(linkTarget, { recursive: true });
    await writeFile(path.join(linkTarget, "config"), "[core]\n\tbare = false");
    await rm(path.join(gitDir, "config"), { force: true });
    await symlink(linkTarget, path.join(gitDir, "config"), "junction");
    await expect(gitConfigNeutralizationArgs(gitDir)).rejects.toMatchObject({
      code: "E_GIT_UNSUPPORTED",
    });
  });
});