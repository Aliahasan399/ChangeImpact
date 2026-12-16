#!/usr/bin/env node
/* global process */
/**
 * Generate a CycloneDX 1.6 SBOM for the CLI release closure.
 *
 * 1. Resolve an npm lockfile from the verified release tarballs in an empty
 *    temporary directory (no workspace links).
 * 2. Run the pinned @cyclonedx/cyclonedx-npm generator against that lockfile.
 * 3. Attach SHA-256 hashes of the ten workspace tarballs from the release
 *    manifest so the SBOM is traceable to the exact published artifacts.
 *
 * Usage: node scripts/release/generate-sbom.mjs <tarballDir> [outputFile]
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_VERSION, sha256File } from "./cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const tarDir = path.resolve(root, argv[0] ?? "release-artifacts/cli");
const manifestPath = path.join(tarDir, "cli-packages-manifest.json");
const outputFile = path.resolve(
  root,
  argv[1] ?? path.join(tarDir, `changeimpact-cli-${RELEASE_VERSION}.cdx.json`),
);

function fail(message) {
  process.stderr.write(`generate-sbom: ${message}\n`);
  process.exit(1);
}

function quoteForCmd(value) {
  return /[\s"&|<>^()]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function runTool(command, args, cwd, label) {
  const windows = process.platform === "win32";
  const result = spawnSync(
    windows ? (process.env.ComSpec ?? "cmd.exe") : command,
    windows
      ? ["/d", "/s", "/c", [command, ...args].map(quoteForCmd).join(" ")]
      : args,
    {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error !== undefined) {
    fail(`${label} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(
      `${label} exited ${String(result.status)}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

if (!existsSync(manifestPath)) {
  fail(`manifest not found: ${manifestPath}`);
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (manifest.version !== RELEASE_VERSION) {
  fail(`manifest version ${manifest.version} does not match ${RELEASE_VERSION}`);
}
if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
  fail("manifest lists no packages");
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-sbom-"));
try {
  mkdirSync(path.join(tempDir, "tarballs"), { recursive: true });
  writeFileSync(
    path.join(tempDir, "package.json"),
    `${JSON.stringify(
      {
        name: "changeimpact-cli-release",
        version: RELEASE_VERSION,
        private: true,
        description:
          "CycloneDX SBOM root for the ChangeImpact CLI npm publication closure",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const tarballArgs = [];
  for (const item of manifest.packages) {
    if (item.version !== RELEASE_VERSION) {
      fail(`${item.name} manifest version mismatch`);
    }
    const fileName = path.basename(item.tarball);
    const source = path.join(tarDir, fileName);
    if (!existsSync(source)) {
      fail(`missing tarball ${fileName}`);
    }
    if (sha256File(source) !== item.sha256) {
      fail(`checksum mismatch for ${fileName}`);
    }
    copyFileSync(source, path.join(tempDir, "tarballs", fileName));
    tarballArgs.push(`./tarballs/${fileName}`);
  }

  runTool(
    "npm",
    [
      "install",
      "--package-lock-only",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      ...tarballArgs,
    ],
    tempDir,
    "npm install --package-lock-only",
  );

  const toolBin = path.join(
    root,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "cyclonedx-npm.cmd" : "cyclonedx-npm",
  );
  if (!existsSync(toolBin)) {
    fail("cyclonedx-npm is not installed; run pnpm install (devDependency @cyclonedx/cyclonedx-npm@7.0.1)");
  }
  const rawSbom = path.join(tempDir, "sbom.raw.json");
  runTool(
    toolBin,
    [
      "--package-lock-only",
      "--output-format",
      "JSON",
      "--spec-version",
      "1.6",
      "--output-file",
      rawSbom,
    ],
    tempDir,
    "cyclonedx-npm",
  );

  const sbom = JSON.parse(readFileSync(rawSbom, "utf8"));
  if (sbom.bomFormat !== "CycloneDX" || sbom.specVersion !== "1.6") {
    fail("cyclonedx-npm output is not a CycloneDX 1.6 document");
  }
  if (!Array.isArray(sbom.components)) {
    fail("CycloneDX SBOM has no components array");
  }

  const components = sbom.components;
  const findComponent = (name) =>
    components.find((component) => {
      const group = component.group ?? "";
      const fullName = group.length > 0 ? `${group}/${component.name}` : component.name;
      return fullName === name;
    });

  const missing = [];
  for (const item of manifest.packages) {
    const component = findComponent(item.name);
    if (component === undefined) {
      missing.push(item.name);
      continue;
    }
    if (component.version !== item.version) {
      fail(`${item.name}: SBOM version ${component.version} != ${item.version}`);
    }
    const existingHashes = Array.isArray(component.hashes) ? component.hashes : [];
    const existingSha256 = existingHashes.find((hash) => hash.alg === "SHA-256");
    if (existingSha256 !== undefined && existingSha256.content !== item.sha256) {
      fail(`${item.name}: SBOM SHA-256 differs from release tarball`);
    }
    if (existingSha256 === undefined) {
      existingHashes.push({ alg: "SHA-256", content: item.sha256 });
    }
    component.hashes = existingHashes;
    const properties = Array.isArray(component.properties) ? component.properties : [];
    if (!properties.some((property) => property.name === "cdx:changeimpact:tarball")) {
      properties.push({ name: "cdx:changeimpact:tarball", value: item.tarball });
    }
    component.properties = properties;
  }
  if (missing.length > 0) {
    fail(`SBOM is missing workspace package(s): ${missing.join(", ")}`);
  }

  const metadata = sbom.metadata ?? {};
  const metadataProps = Array.isArray(metadata.properties) ? metadata.properties : [];
  for (const [name, value] of [
    ["cdx:changeimpact:release-version", RELEASE_VERSION],
    ["cdx:changeimpact:closure-manifest-sha256", sha256File(manifestPath)],
  ]) {
    if (!metadataProps.some((property) => property.name === name)) {
      metadataProps.push({ name, value });
    }
  }
  metadata.properties = metadataProps;
  metadata.licenses = metadata.licenses ?? [{ license: { id: "MIT" } }];
  sbom.metadata = metadata;

  // Deterministic formatting; the generator's timestamp/serial number remain.
  const text = `${JSON.stringify(sbom, null, 2)}\n`;
  mkdirSync(path.dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, text, "utf8");
  process.stdout.write(
    `${JSON.stringify({
      sbom: path.basename(outputFile),
      specVersion: sbom.specVersion,
      components: components.length,
      workspaceComponents: manifest.packages.length,
      sha256: createHash("sha256").update(text).digest("hex"),
    })}\n`,
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
