import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CLI_CLOSURE,
  PRIVATE_SERVER_PACKAGES,
  RELEASE_VERSION,
} from "../scripts/release/cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  engines?: Record<string, string>;
  publishConfig?: { access?: string };
  files?: string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  bin?: Record<string, string>;
}

function readManifest(relativeDir: string): PackageManifest {
  return JSON.parse(
    readFileSync(path.join(root, relativeDir, "package.json"), "utf8"),
  ) as PackageManifest;
}

const trackedManifests = execFileSync(
  "git",
  ["ls-files", "package.json", "packages/*/package.json", "apps/*/package.json", "integrations/*/package.json"],
  { cwd: root, encoding: "utf8" },
)
  .split(/\r?\n/u)
  .filter(Boolean);

describe("P8-7 CLI npm packaging contract (ADR-035 R-H/A13)", () => {
  it("bumps every workspace package and the root congruently with an MIT license", () => {
    expect(trackedManifests.length).toBeGreaterThanOrEqual(16);
    for (const relative of trackedManifests) {
      const manifest = readManifest(path.dirname(relative));
      expect(manifest.version, relative).toBe(RELEASE_VERSION);
      expect(manifest.license, relative).toBe("MIT");
    }
    expect(readManifest(".").private).toBe(true);
    const license = readFileSync(path.join(root, "LICENSE"), "utf8");
    expect(license).toContain("MIT License");
  });

  it("un-privates exactly the CLI closure and keeps server-only packages private", () => {
    const closureDirs = new Set(CLI_CLOSURE.map((entry) => entry.dir));
    for (const entry of CLI_CLOSURE) {
      const manifest = readManifest(entry.dir);
      expect(manifest.name).toBe(entry.name);
      expect(manifest.private, entry.name).not.toBe(true);
      expect(manifest.publishConfig?.access, entry.name).toBe("public");
      expect(manifest.engines?.node, entry.name).toBe(">=24");
      expect(manifest.files, entry.name).toEqual([
        "dist",
        "!dist/**/*.map",
        "!dist/.tsbuildinfo",
      ]);
    }
    expect(
      CLI_CLOSURE.map((entry) => entry.name).sort(),
    ).toEqual([
      "@changeimpact/ai",
      "@changeimpact/analyzer-ts",
      "@changeimpact/cli",
      "@changeimpact/core",
      "@changeimpact/engine",
      "@changeimpact/git-intel",
      "@changeimpact/postgres-store",
      "@changeimpact/repo-intel",
      "@changeimpact/report",
      "@changeimpact/server-store",
    ].sort());
    const privateNames = new Set<string>();
    for (const relative of trackedManifests) {
      const dir = path.dirname(relative);
      if (closureDirs.has(dir) || dir === ".") continue;
      const manifest = readManifest(dir);
      if (manifest.name.startsWith("@changeimpact/")) {
        expect(manifest.private, manifest.name).toBe(true);
        privateNames.add(manifest.name);
      }
    }
    for (const name of PRIVATE_SERVER_PACKAGES) {
      expect(privateNames.has(name), `${name} must stay private`).toBe(true);
    }
  });

  it("never makes a publishable package depend on a private workspace package", () => {
    for (const entry of CLI_CLOSURE) {
      const manifest = readManifest(entry.dir);
      for (const [depName, range] of Object.entries(manifest.dependencies ?? {})) {
        if (!depName.startsWith("@changeimpact/")) continue;
        expect(range, `${entry.name} -> ${depName}`).toBe("workspace:*");
        expect(
          CLI_CLOSURE.some((candidate) => candidate.name === depName),
          `${entry.name} depends on ${depName} outside the publishable closure`,
        ).toBe(true);
      }
    }
  });

  it("pins the CLI version output and package metadata to the release version", () => {
    const cliManifest = readManifest("apps/cli");
    expect(cliManifest.name).toBe("@changeimpact/cli");
    expect(cliManifest.version).toBe(RELEASE_VERSION);
    expect(cliManifest.bin?.changeimpact).toBe("./dist/index.js");
    const source = readFileSync(path.join(root, "apps/cli/src/index.ts"), "utf8");
    const match = /export const CLI_VERSION = "([^"]+)";/u.exec(source);
    expect(match?.[1]).toBe(RELEASE_VERSION);
    expect(existsSync(path.join(root, "apps/cli/README.md"))).toBe(true);
  });

  it("emits the release version in every report and analysis tool-version constant", () => {
    const constants = [
      ["packages/report/src/build.ts", "TOOL_VERSION"],
      ["packages/analyzer-ts/src/analyze.ts", "ANALYZER_TS_VERSION"],
      ["packages/repo-intel/src/scan.ts", "REPO_INTEL_VERSION"],
      ["packages/git-intel/src/exec.ts", "GIT_INTEL_VERSION"],
    ];
    for (const [file, constant] of constants) {
      const source = readFileSync(path.join(root, file), "utf8");
      const match = new RegExp(`export const ${constant} = "([^"]+)";`, "u").exec(source);
      expect(match?.[1], `${file} ${constant}`).toBe(RELEASE_VERSION);
    }
  });

  it("pins every third-party GitHub Action in workflows to a full commit SHA", () => {
    const workflowDir = path.join(root, ".github/workflows");
    const files = readdirSync(workflowDir).filter(
      (file) => file.endsWith(".yml") || file.endsWith(".yaml"),
    );
    expect(files.length).toBeGreaterThanOrEqual(2);
    let actionRefs = 0;
    for (const file of files) {
      const raw = readFileSync(path.join(workflowDir, file), "utf8");
      expect(raw.startsWith("\uFEFF"), `${file} must not start with a UTF-8 BOM`).toBe(false);
      const text = raw.replaceAll("\r\n", "\n");
      for (const line of text.split("\n")) {
        const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/u.exec(line);
        if (match === null) continue;
        const ref = match[1] ?? "";
        if (ref.startsWith("./")) continue;
        actionRefs += 1;
        expect(ref, `${file}: ${ref}`).toMatch(/^[^@\s]+@[0-9a-f]{40}$/u);
      }
    }
    expect(actionRefs).toBeGreaterThanOrEqual(10);
  });

  it("keeps release publishing OIDC-only, least-privilege, and supply-chain gated", () => {
    const release = readFileSync(
      path.join(root, ".github/workflows/release.yml"),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(release).toContain('tags:\n      - "v*.*.*"');
    expect(release).toContain("workflow_dispatch:");
    // OIDC token minting appears only in the two intended publish jobs:
    // the push-tag publish job and the manual existing-release publish job.
    const publishStart = release.indexOf("\n  publish:\n");
    const releaseStart = release.indexOf("\n  github-release:\n");
    const existingPublishStart = release.indexOf("\n  publish-existing-release:\n");
    expect(publishStart).toBeGreaterThan(-1);
    expect(releaseStart).toBeGreaterThan(publishStart);
    expect(existingPublishStart).toBeGreaterThan(releaseStart);
    const publishBlock = release.slice(publishStart, releaseStart);
    const releaseBlock = release.slice(releaseStart, existingPublishStart);
    const existingPublishBlock = release.slice(existingPublishStart);
    expect(release.match(/id-token: write/gu)?.length).toBe(2);
    expect(publishBlock.match(/id-token: write/gu)?.length).toBe(1);
    expect(existingPublishBlock.match(/id-token: write/gu)?.length).toBe(1);
    expect(releaseBlock).not.toContain("id-token: write");
    expect(release.slice(0, publishStart)).not.toContain("id-token: write");
    // No long-lived npm token, and publication is gated by an explicit variable.
    expect(release).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/u);
    expect(release).toContain("vars.NPM_TRUSTED_PUBLISHING_ENABLED == 'true'");
    expect(release).toContain("RELEASE_TAG: ${{ inputs.tag || github.ref_name }}");
    expect(release).toContain('--tag "$RELEASE_TAG"');
    expect(release).not.toContain('--tag "${{');
    expect(release).not.toContain("changeimpact-cli-1.0.0.cdx.json");
    expect(release).toContain("node scripts/release/publish-cli.mjs release-artifacts");
    expect(release).toContain("actions/attest-build-provenance@");
    expect(release).toContain("node scripts/release/audit-licenses.mjs");
    expect(release).toContain("node scripts/release/generate-sbom.mjs");
    expect(release).toContain("node scripts/release/generate-checksums.mjs");
    // Both publish and github-release are tag-push only (never dispatch).
    expect(publishBlock).toContain("github.event_name == 'push'");
    expect(publishBlock).toContain("startsWith(github.ref, 'refs/tags/')");
    expect(releaseBlock).toContain("github.event_name == 'push'");
    expect(releaseBlock).toContain("startsWith(github.ref, 'refs/tags/')");
    // Write scopes exist only in their intended jobs.
    expect(release.match(/attestations: write/gu)?.length).toBe(1);
    expect(publishBlock).toContain("attestations: write");
    expect(release.match(/contents: write/gu)?.length).toBe(1);
    expect(releaseBlock).toContain("contents: write");
    expect(releaseBlock).not.toContain("attestations: write");
    expect(existingPublishBlock).toContain("contents: read");
    expect(existingPublishBlock).not.toContain("contents: write");
    expect(existingPublishBlock).not.toContain("attestations: write");
    expect(existingPublishBlock).not.toContain("actions: write");
    expect(existingPublishBlock).not.toContain("pnpm");
    expect(existingPublishBlock).not.toContain("upload-artifact");
    expect(existingPublishBlock).not.toContain("download-artifact");
    expect(existingPublishBlock).not.toContain("attest-build-provenance");
    expect(existingPublishBlock).not.toContain("--clobber");
    expect(existingPublishBlock).not.toContain("gh release");

    const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8")
      .replaceAll("\r\n", "\n");
    expect(ci).toMatch(/^name: CI\n\non:\n {2}push:\n {2}pull_request:\n\npermissions:\n {2}contents: read\n/u);
    expect(ci).toContain("supply-chain:");
    expect(ci).not.toContain("--tag v1.0.0");
    expect(ci).not.toContain("changeimpact-cli-1.0.0.cdx.json");
    expect(ci).toContain("check-release-tag.mjs --expect-release-tag");
    expect(ci).toContain("pnpm audit --prod --audit-level high");
    expect(ci).toContain("node scripts/release/audit-licenses.mjs");
    expect(ci).toContain("node scripts/release/generate-sbom.mjs");
    expect(ci).toContain("node scripts/release/generate-checksums.mjs");
  });
});
