#!/usr/bin/env node
/* global process */
/**
 * Generate and verify SHA256SUMS for release artifacts.
 *
 * Usage:
 *   node scripts/release/generate-checksums.mjs <directory>
 *   node scripts/release/generate-checksums.mjs <directory> --verify
 *
 * Format is compatible with sha256sum: "<sha256>  <relative/posix/path>".
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const verify = argv.includes("--verify");
const positional = argv.filter((arg) => !arg.startsWith("--"));
const targetDir = path.resolve(positional[0] ?? "release-artifacts/release");

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
  process.stderr.write(`generate-checksums: not a directory: ${targetDir}\n`);
  process.exit(2);
}

function collectFiles(dir, prefix = "") {
  const files = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix.length > 0 ? `${prefix}/${name.name}` : name.name;
    if (relative === "SHA256SUMS") continue;
    const abs = path.join(dir, name.name);
    if (name.isDirectory()) {
      files.push(...collectFiles(abs, relative));
    } else if (name.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const files = collectFiles(targetDir).sort(compareCodePoints);
const checksumPath = path.join(targetDir, "SHA256SUMS");

if (verify) {
  if (!existsSync(checksumPath)) {
    process.stderr.write("generate-checksums: SHA256SUMS is missing\n");
    process.exit(1);
  }
  const entries = readFileSync(checksumPath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0);
  const failures = [];
  const verifiedPaths = new Set();
  for (const line of entries) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/u.exec(line);
    if (match === null) {
      failures.push(`malformed checksum line: ${line.slice(0, 80)}`);
      continue;
    }
    const [, expected, relative] = match;
    if (relative.includes("..") || path.isAbsolute(relative) || relative.includes("\\")) {
      failures.push(`unsafe checksum path: ${relative}`);
      continue;
    }
    if (verifiedPaths.has(relative)) {
      failures.push(`duplicate checksum entry: ${relative}`);
      continue;
    }
    verifiedPaths.add(relative);
    const filePath = path.join(targetDir, ...relative.split("/"));
    if (!existsSync(filePath)) {
      failures.push(`missing file: ${relative}`);
      continue;
    }
    const actual = sha256File(filePath);
    if (actual !== expected) {
      failures.push(`checksum mismatch: ${relative}`);
    }
  }
  for (const relative of files) {
    if (!verifiedPaths.has(relative)) {
      failures.push(`unlisted file: ${relative}`);
    }
  }
  if (failures.length > 0) {
    for (const failure of failures) {
      process.stderr.write(`generate-checksums: ${failure}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({ verified: true, files: verifiedPaths.size })}\n`);
  process.exit(0);
}

if (files.length === 0) {
  process.stderr.write("generate-checksums: no files to checksum\n");
  process.exit(1);
}
const lines = files.map((relative) => {
  const filePath = path.join(targetDir, ...relative.split("/"));
  return `${sha256File(filePath)}  ${relative}`;
});
writeFileSync(checksumPath, `${lines.join("\n")}\n`, "utf8");
process.stdout.write(
  `${JSON.stringify({ wrote: "SHA256SUMS", files: files.length, bytes: statSync(checksumPath).size })}\n`,
);
