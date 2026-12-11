#!/usr/bin/env node
/* global process, console */
/**
 * CI Git environment gate (ADR-030 §2/§29): verify the `git` resolved from
 * PATH satisfies the platform version floor and ABI expectations.
 *
 * Usage: node scripts/ci/verify-git.mjs <platform> <minVersion> <sizeofLong|4or8> <sizeofSizeT> [exactVersion]
 *   platform:     win32 | linux
 *   minVersion:   e.g. 2.55.0 (numeric tuple, never lexicographic)
 *   sizeofLong:   4 | 8 | 4or8
 *   exactVersion: optional exact x.y.z the parsed version must equal
 *
 * Exits non-zero with a diagnostic on any failure; prints the parsed facts
 * on success. No assertions are advisory: this script is the gate.
 */
import { execFileSync } from "node:child_process";

const [, , platform, minVersion, longSpec, sizeTSpec, exactVersion] = process.argv;
if (!platform || !minVersion || !longSpec || !sizeTSpec) {
  console.error("usage: verify-git.mjs <platform> <minVersion> <sizeofLong|4or8> <sizeofSizeT> [exactVersion]");
  process.exit(2);
}

function fail(message) {
  console.error(`verify-git: FAIL: ${message}`);
  process.exit(1);
}

let raw;
try {
  raw = execFileSync("git", ["version", "--build-options"], { encoding: "utf8" });
} catch (error) {
  fail(`could not execute 'git version --build-options': ${error.message}`);
}

const lines = raw.split(/\r?\n/u);
const versionMatch = /^git version (\d+)\.(\d+)\.(\d+)(?:\..*)?$/.exec(lines[0] ?? "");
if (versionMatch === null) {
  fail(`first probe line is not a Git version line: ${JSON.stringify(lines[0] ?? "")}`);
}
const actual = [versionMatch[1], versionMatch[2], versionMatch[3]].map(Number);
const minimum = minVersion.split(".").map(Number);
if (minimum.length !== 3 || minimum.some((n) => !Number.isSafeInteger(n))) {
  fail(`invalid minimum version argument: ${minVersion}`);
}
const compare = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
};
if (compare(actual, minimum) < 0) {
  fail(`Git ${actual.join(".")} is below required floor ${minVersion}`);
}
if (exactVersion) {
  const exact = exactVersion.split(".").map(Number);
  if (compare(actual, exact) !== 0) {
    fail(`Git ${actual.join(".")} does not equal required exact version ${exactVersion}`);
  }
}

function exactlyOneField(prefix, pattern) {
  const seen = lines.filter((line) => line.startsWith(prefix));
  if (seen.length !== 1) {
    fail(`expected exactly one '${prefix}' field, found ${seen.length}`);
  }
  const match = pattern.exec(seen[0]);
  if (match === null) {
    fail(`malformed '${prefix}' field: ${JSON.stringify(seen[0])}`);
  }
  return Number(match[1]);
}

const sizeofLong = exactlyOneField("sizeof-long:", /^sizeof-long: (\d+)$/);
const sizeofSizeT = exactlyOneField("sizeof-size_t:", /^sizeof-size_t: (\d+)$/);

const allowedLong = longSpec === "4or8" ? [4, 8] : [Number(longSpec)];
if (!allowedLong.includes(sizeofLong)) {
  fail(`sizeof-long ${sizeofLong} not in allowed set [${allowedLong.join(", ")}] for platform ${platform}`);
}
if (sizeofSizeT !== Number(sizeTSpec)) {
  fail(`sizeof-size_t ${sizeofSizeT} !== required ${sizeTSpec}`);
}

console.log(
  `verify-git: OK platform=${platform} version=${actual.join(".")} sizeof-long=${sizeofLong} sizeof-size_t=${sizeofSizeT}`,
);
