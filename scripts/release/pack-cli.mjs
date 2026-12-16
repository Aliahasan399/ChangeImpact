#!/usr/bin/env node
/* global process */
/**
 * Build `pnpm pack` tarballs for the @changeimpact/cli publication closure.
 *
 * Usage: node scripts/release/pack-cli.mjs [outDir]
 *
 * Requires a completed workspace build (`pnpm build`). Workspace dependency
 * ranges are rewritten by pnpm from `workspace:*` to the exact release
 * version in each tarball manifest; root LICENSE is packed automatically.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLI_CLOSURE,
  RELEASE_VERSION,
  sha256File,
  tarballFileName,
} from "./cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = path.resolve(root, process.argv[2] ?? "release-artifacts/cli");

function fail(message) {
  process.stderr.write(`pack-cli: ${message}\n`);
  process.exit(1);
}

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
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error !== undefined) {
    fail(`failed to start pnpm: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(
      `pnpm ${args.join(" ")} exited ${String(result.status)}\n${result.stdout ?? ""}${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

if (!existsSync(path.join(root, "LICENSE"))) {
  fail("root LICENSE is missing; it is packed into every workspace package");
}

for (const entry of CLI_CLOSURE) {
  const pkgDir = path.join(root, entry.dir);
  const manifestPath = path.join(pkgDir, "package.json");
  if (!existsSync(manifestPath)) {
    fail(`missing manifest for ${entry.name} at ${entry.dir}/package.json`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.name !== entry.name) {
    fail(`${entry.dir}/package.json is ${manifest.name}, expected ${entry.name}`);
  }
  if (manifest.version !== RELEASE_VERSION) {
    fail(
      `${entry.name} is version ${manifest.version}; the release closure must be ${RELEASE_VERSION}`,
    );
  }
  if (manifest.private === true) {
    fail(`${entry.name} is still private; publishable packages must not set private`);
  }
  for (const required of entry.requiredFiles) {
    const abs = path.join(pkgDir, required);
    if (!existsSync(abs) || statSync(abs).size === 0) {
      fail(
        `${entry.name} is missing build output ${entry.dir}/${required}; run pnpm build first`,
      );
    }
  }
}

// Never delete the output directory recursively: it may be a user-supplied
// path. Only remove artifacts from a previous pack run.
mkdirSync(outDir, { recursive: true });
for (const name of readdirSync(outDir)) {
  if (name.endsWith(".tgz") || name === "cli-packages-manifest.json") {
    rmSync(path.join(outDir, name), { force: true });
  }
}

const tarballs = [];
for (const entry of CLI_CLOSURE) {
  const expected = tarballFileName(entry.name, RELEASE_VERSION);
  runPnpm([
    "--filter",
    entry.name,
    "pack",
    "--pack-destination",
    outDir,
  ]);
  const filePath = path.join(outDir, expected);
  if (!existsSync(filePath)) {
    fail(`pnpm pack did not produce ${expected}`);
  }
  tarballs.push({
    name: entry.name,
    version: RELEASE_VERSION,
    tarball: expected,
    bytes: statSync(filePath).size,
    sha256: sha256File(filePath),
  });
}

const manifest = {
  schemaVersion: "changeimpact-cli-packages@1.0",
  version: RELEASE_VERSION,
  packages: tarballs,
};
const manifestPath = path.join(outDir, "cli-packages-manifest.json");
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
