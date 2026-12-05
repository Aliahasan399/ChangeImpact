import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveGitConfig } from "@changeimpact/core";
import { decodeRawPathBase64, GitRepository } from "@changeimpact/git-intel";
import {
  createGitFixture,
  git,
  gitAvailable,
  removeGitFixture,
} from "../../../test/helpers/git.js";

const available = await gitAvailable();
const fixtures: string[] = [];
const config = resolveGitConfig({ includeUntracked: true });

function rawPath(root: string, name: Buffer): Buffer {
  return Buffer.concat([Buffer.from(root + path.sep, "utf8"), name]);
}

afterEach(async () => {
  for (const root of fixtures.splice(0)) await removeGitFixture(root);
});

async function head(root: string): Promise<string> {
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

describe.skipIf(!available || process.platform === "win32")("Stage 2 POSIX pathname bytes (Linux CI)", () => {
  it("preserves invalid UTF-8, newline and literal-backslash pathname bytes", async () => {
    const root = await createGitFixture({ files: { "base.ts": "base\n" } });
    fixtures.push(root);
    const base = await head(root);
    const weird = [
      Buffer.from([0x69, 0x6e, 0x76, 0x61, 0x6c, 0x69, 0x64, 0xff, 0x2e, 0x74, 0x73]),
      Buffer.from("line\nbreak.ts", "utf8"),
      Buffer.from("back\\slash.ts", "utf8"),
    ];
    for (const name of weird) {
      await fs.writeFile(rawPath(root, name), "weird\n");
    }
    await git(root, ["add", "-A"]);
    await git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "weird"]);
    const repo = await GitRepository.open(root);
    const result = await repo.readRawDiffCommit(base, await head(root), config);
    const seen = new Set(
      result.records.map((record) =>
        "path" in record ? record.path.rawBase64 : record.newPath.rawBase64,
      ),
    );
    for (const name of weird) {
      expect(seen).toContain(name.toString("base64"));
    }
    const decoded = [...seen].map((value) => decodeRawPathBase64(value).toString("latin1"));
    expect(decoded).toContain("line\nbreak.ts");
    expect(decoded).toContain("back\\slash.ts");
  });
});
