#!/usr/bin/env node
/* global process */
/**
 * Verify that the pushed release tag is exactly "v<RELEASE_VERSION>".
 * Usage: node scripts/release/check-release-tag.mjs [--tag <tag>]
 * Falls back to GITHUB_REF_NAME when --tag is omitted.
 */
import { RELEASE_VERSION } from "./cli-closure.mjs";

const argv = process.argv.slice(2);
let tag;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--tag") tag = argv[++i];
}
tag ??= process.env.GITHUB_REF_NAME;
const expected = `v${RELEASE_VERSION}`;
if (tag === undefined || tag.length === 0) {
  process.stderr.write("check-release-tag: no tag supplied (use --tag or GITHUB_REF_NAME)\n");
  process.exit(2);
}
if (tag !== expected) {
  process.stderr.write(
    `check-release-tag: tag ${tag} does not match package version ${RELEASE_VERSION} (expected ${expected})\n`,
  );
  process.exit(1);
}
process.stdout.write(`${JSON.stringify({ tag, version: RELEASE_VERSION, ok: true })}\n`);
