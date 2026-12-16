import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
});
