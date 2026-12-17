#!/usr/bin/env node
/* global process */
/**
 * Production dependency license audit for the ChangeImpact workspace.
 *
 * Traverses `dependencies` + installed `optionalDependencies` (never
 * devDependencies) of every workspace package through the installed pnpm
 * tree. Fails on any missing required dependency, missing/unparseable
 * license, or disallowed license expression. Ordering is code-point
 * deterministic for a given installed tree/platform; the report includes the
 * platform so optional-package differences are explicit. No network access
 * is needed after `pnpm install`; no host paths are written.
 *
 * Usage: node scripts/release/audit-licenses.mjs [--root <dir>] [--out <file>]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareCodePoints,
  resolveProductionGraph,
  workspacePackageDirs,
} from "./dependency-graph.mjs";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
let root = scriptRoot;
let outFile;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--root") {
    root = path.resolve(argv[++i] ?? "");
  } else if (argv[i] === "--out") {
    outFile = path.resolve(argv[++i] ?? "");
  } else {
    process.stderr.write(`audit-licenses: unknown argument ${argv[i]}\n`);
    process.exit(2);
  }
}

const ALLOWED_LICENSES = [
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "ISC",
  "MIT",
];

// Optional Next.js image-processing binaries pull libvips under
// LGPL-3.0-or-later (composite Apache-2.0 AND LGPL-3.0-or-later in some
// platform builds). They are optional, not part of the CLI npm closure, and
// are dynamically linked/used as separate binaries rather than modified.
const EXCEPTIONS = [
  {
    id: "sharp-platform-binary-lgpl",
    packagePattern: /^@img\/sharp-(?:libvips-)?[a-z0-9-]+$/u,
    expressions: ["LGPL-3.0-or-later", "Apache-2.0 AND LGPL-3.0-or-later"],
    reason:
      "Optional Next.js sharp/libvips platform binary; not in the CLI npm closure; weak copyleft, unmodified separate dependency.",
  },
];

const ALLOWED_SET = new Set(ALLOWED_LICENSES);

function normalizedExpression(expression) {
  return expression.replaceAll("(", " ").replaceAll(")", " ").replace(/\s+/gu, " ").trim();
}

function permissiveExpression(expression) {
  const tokens = normalizedExpression(expression)
    .split(/\s+(?:AND|OR)\s+/u)
    .map((token) => token.trim());
  return tokens.length > 0 && tokens.every((token) => ALLOWED_SET.has(token));
}

function classify(packageName, expression) {
  const normalized = normalizedExpression(expression);
  if (permissiveExpression(normalized)) {
    return { allowed: true, exception: undefined };
  }
  for (const exception of EXCEPTIONS) {
    if (
      exception.packagePattern.test(packageName) &&
      exception.expressions.includes(normalized)
    ) {
      return { allowed: true, exception: exception.id };
    }
  }
  return { allowed: false, exception: undefined };
}

const workspaceDirs = workspacePackageDirs(root);
if (workspaceDirs.length === 0) {
  process.stderr.write(`audit-licenses: no workspace packages found under ${root}\n`);
  process.exit(2);
}

const graph = resolveProductionGraph(root, workspaceDirs);
const failures = [...graph.failures];
const packages = [];
const exceptions = [];

for (const node of graph.nodes.values()) {
  const verdict = classify(node.name, node.license);
  if (!verdict.allowed) {
    failures.push({
      code: "disallowed_license",
      package: node.id,
      license: node.license,
      reason: "license expression is not in the allowlist or documented exceptions",
    });
  }
  if (node.workspace) continue;
  packages.push({
    name: node.name,
    version: node.version,
    license: node.license,
    allowed: verdict.allowed,
    ...(verdict.exception !== undefined ? { exception: verdict.exception } : {}),
  });
  if (verdict.exception !== undefined) {
    exceptions.push({
      name: node.name,
      version: node.version,
      license: node.license,
      exception: verdict.exception,
    });
  }
}

packages.sort((a, b) =>
  a.name === b.name ? compareCodePoints(a.version, b.version) : compareCodePoints(a.name, b.name),
);
exceptions.sort((a, b) =>
  a.name === b.name ? compareCodePoints(a.version, b.version) : compareCodePoints(a.name, b.name),
);
failures.sort((a, b) =>
  compareCodePoints(`${a.package}|${a.code}`, `${b.package}|${b.code}`),
);

const byLicense = {};
for (const license of [...new Set(packages.map((pkg) => pkg.license))].sort(compareCodePoints)) {
  byLicense[license] = packages.filter((pkg) => pkg.license === license).length;
}

const workspacePackages = [...graph.nodes.values()]
  .filter((node) => node.workspace)
  .map((node) => ({
    name: node.name,
    version: node.version,
    license: node.license,
    path: path.relative(root, node.dir).replaceAll("\\", "/"),
  }))
  .sort((a, b) => compareCodePoints(a.name, b.name));

const report = {
  schemaVersion: "changeimpact-license-audit@1",
  platform: { os: process.platform, arch: process.arch },
  policy: {
    allowedLicenses: ALLOWED_LICENSES,
    exceptions: EXCEPTIONS.map((exception) => ({
      id: exception.id,
      packagePattern: exception.packagePattern.source,
      expressions: exception.expressions,
      reason: exception.reason,
    })),
  },
  workspacePackages,
  summary: {
    dependencies: packages.length,
    failures: failures.length,
    exceptions: exceptions.length,
    skippedOptional: graph.skippedOptional.length,
    byLicense,
  },
  exceptions,
  skippedOptional: graph.skippedOptional,
  failures,
  packages,
};

const text = `${JSON.stringify(report, null, 2)}\n`;
if (outFile !== undefined) {
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, text, "utf8");
  process.stdout.write(
    `${JSON.stringify({ ok: failures.length === 0, ...report.summary, out: path.basename(outFile) })}\n`,
  );
} else {
  process.stdout.write(text);
}
if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(
      `audit-licenses: ${failure.code} ${failure.package}${failure.license ? ` (${failure.license})` : ""}: ${failure.reason}\n`,
    );
  }
  process.exit(1);
}
