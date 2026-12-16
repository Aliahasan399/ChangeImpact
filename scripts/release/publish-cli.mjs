#!/usr/bin/env node
/* global process */
/**
 * Publish the verified release tarballs from the CLI closure manifest in
 * dependency order using pnpm. In CI the publish job grants `id-token: write`
 * so pnpm's trusted publishing (OIDC) obtains short-lived registry
 * credentials and attaches provenance; no long-lived npm token is used.
 *
 * Usage: node scripts/release/publish-cli.mjs <tarballDir> [--dry-run]
 *
 * The caller is responsible for the operator prerequisite: npm scope
 * ownership and trusted-publisher configuration for each package name.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_VERSION, sha256File } from "./cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const positional = argv.filter((arg) => !arg.startsWith("--"));
const tarDir = path.resolve(root, positional[0] ?? "release-artifacts/release");
const manifestPath = path.join(tarDir, "cli-packages-manifest.json");

function quoteForCmd(value) {
  return /[\s"&|<>^()]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function runPnpm(args) {
  const windows = process.platform === "win32";
  const result = spawnSync(
    windows ? (process.env.ComSpec ?? "cmd.exe") : "pnpm",
    windows
      ? ["/d", "/s", "/c", `pnpm ${args.map(quoteForCmd).join(" ")}`]
      : args,
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.error !== undefined) {
    throw new Error(`failed to start pnpm: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `pnpm ${args.join(" ")} exited ${String(result.status)}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

if (!existsSync(manifestPath)) {
  process.stderr.write(`publish-cli: manifest not found: ${manifestPath}\n`);
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (manifest.version !== RELEASE_VERSION) {
  process.stderr.write(
    `publish-cli: manifest version ${manifest.version} does not match ${RELEASE_VERSION}\n`,
  );
  process.exit(1);
}
if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
  process.stderr.write("publish-cli: manifest lists no packages\n");
  process.exit(1);
}

// Preflight every tarball before the first publish: a partial release is worse
// than refusing to start.
const preflight = [];
for (const item of manifest.packages) {
  if (item.version !== RELEASE_VERSION) {
    process.stderr.write(`publish-cli: ${item.name} manifest version mismatch\n`);
    process.exit(1);
  }
  const tarballPath = path.join(tarDir, path.basename(item.tarball));
  if (!existsSync(tarballPath)) {
    process.stderr.write(`publish-cli: missing tarball ${item.tarball}\n`);
    process.exit(1);
  }
  if (sha256File(tarballPath) !== item.sha256) {
    process.stderr.write(`publish-cli: checksum mismatch for ${item.tarball}\n`);
    process.exit(1);
  }
  preflight.push({ ...item, tarballPath });
}

for (const item of preflight) {
  const args = [
    "publish",
    item.tarballPath,
    "--access",
    "public",
    "--no-git-checks",
    "--provenance",
    "--tag",
    "latest",
  ];
  if (dryRun) args.push("--dry-run");
  runPnpm(args);
  process.stdout.write(
    `${JSON.stringify({ event: dryRun ? "publish.dry_run" : "publish.done", name: item.name, version: item.version })}\n`,
  );
}
