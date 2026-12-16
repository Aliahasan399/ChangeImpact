#!/usr/bin/env node
/* global process */
/**
 * Production dependency license audit for the ChangeImpact workspace.
 *
 * Traverses `dependencies` + `optionalDependencies` (never devDependencies)
 * of every workspace package through the installed pnpm store. Fails on any
 * missing required dependency, missing/unparseable license, or disallowed
 * license expression. Output is deterministic (sorted, no timestamps or host
 * paths). No network access is needed after `pnpm install`.
 *
 * Usage: node scripts/release/audit-licenses.mjs [--root <dir>] [--out <file>]
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function workspacePackageDirs(workspaceRoot) {
  const dirs = [];
  for (const parent of ["packages", "apps", "integrations"]) {
    const parentDir = path.join(workspaceRoot, parent);
    if (!existsSync(parentDir)) continue;
    for (const name of readdirSync(parentDir).sort()) {
      const dir = path.join(parentDir, name);
      if (existsSync(path.join(dir, "package.json"))) dirs.push(dir);
    }
  }
  return dirs;
}

function licenseText(pkg) {
  if (typeof pkg.license === "string") return pkg.license.trim();
  if (pkg.license && typeof pkg.license === "object" && typeof pkg.license.type === "string") {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses)) {
    const values = pkg.licenses
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter((item) => typeof item === "string" && item.length > 0);
    if (values.length > 0) return values.join(" OR ");
  }
  return "UNLICENSED";
}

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

function resolvePackageJson(name, fromDir) {
  const require = createRequire(path.join(fromDir, "package.json"));
  try {
    return require.resolve(`${name}/package.json`);
  } catch {
    // Exports maps sometimes hide package.json; fall back to the main entry.
  }
  try {
    let dir = path.dirname(require.resolve(name));
    for (let depth = 0; depth < 12; depth += 1) {
      const candidate = path.join(dir, "package.json");
      if (existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // fall through to node_modules walk
  }
  let dir = fromDir;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const workspaceDirs = workspacePackageDirs(root);
if (workspaceDirs.length === 0) {
  process.stderr.write(`audit-licenses: no workspace packages found under ${root}\n`);
  process.exit(2);
}

const workspacePackages = [];
const workspaceNames = new Set();
for (const dir of workspaceDirs) {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const relative = path.relative(root, dir).replaceAll("\\", "/");
  workspacePackages.push({
    name: pkg.name,
    version: pkg.version,
    license: licenseText(pkg),
    path: relative,
  });
  workspaceNames.add(pkg.name);
}

const packages = new Map();
const failures = [];
const skippedOptional = [];
const visitedContexts = new Set();

function visit(name, fromDir, fromLabel, optional) {
  if (workspaceNames.has(name) || name === "changeimpact") return;
  const contextKey = `${fromDir}|${name}`;
  if (visitedContexts.has(contextKey)) return;
  visitedContexts.add(contextKey);
  const packageJsonPath = resolvePackageJson(name, fromDir);
  if (packageJsonPath === undefined) {
    if (optional) {
      skippedOptional.push({ name, from: fromLabel });
    } else {
      failures.push({
        code: "missing_dependency",
        package: name,
        from: fromLabel,
        reason: "required dependency could not be resolved in installed node_modules",
      });
    }
    return;
  }
  const dir = path.dirname(packageJsonPath);
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    failures.push({
      code: "invalid_manifest",
      package: name,
      from: fromLabel,
      reason: "dependency package.json is not valid JSON",
    });
    return;
  }
  const id = `${pkg.name}@${pkg.version}`;
  const expression = licenseText(pkg);
  const verdict = classify(pkg.name, expression);
  const existing = packages.get(id);
  if (existing === undefined) {
    packages.set(id, {
      name: pkg.name,
      version: pkg.version,
      license: expression,
      allowed: verdict.allowed,
      ...(verdict.exception !== undefined ? { exception: verdict.exception } : {}),
    });
    if (!verdict.allowed) {
      failures.push({
        code: "disallowed_license",
        package: id,
        license: expression,
        reason: "license expression is not in the allowlist or documented exceptions",
      });
    }
  }
  const deps = Object.keys(pkg.dependencies ?? {});
  const optionalDeps = Object.keys(pkg.optionalDependencies ?? {});
  for (const depName of deps) {
    visit(depName, dir, id, optionalDeps.includes(depName));
  }
  for (const depName of optionalDeps) {
    if (!deps.includes(depName)) visit(depName, dir, id, true);
  }
}

for (const dir of workspaceDirs) {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const label = `${pkg.name}@${pkg.version}`;
  const optionalDeps = Object.keys(pkg.optionalDependencies ?? {});
  for (const depName of Object.keys(pkg.dependencies ?? {})) {
    visit(depName, dir, label, optionalDeps.includes(depName));
  }
  for (const depName of optionalDeps) {
    if (!(depName in (pkg.dependencies ?? {}))) visit(depName, dir, label, true);
  }
}

const sortedPackages = [...packages.values()].sort((a, b) =>
  a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
);
const byLicense = {};
for (const pkg of sortedPackages) {
  byLicense[pkg.license] = (byLicense[pkg.license] ?? 0) + 1;
}
const exceptionPackages = sortedPackages
  .filter((pkg) => pkg.exception !== undefined)
  .map((pkg) => ({ name: pkg.name, version: pkg.version, license: pkg.license, exception: pkg.exception }));
skippedOptional.sort((a, b) =>
  a.name === b.name ? a.from.localeCompare(b.from) : a.name.localeCompare(b.name),
);
failures.sort((a, b) =>
  `${a.package}|${a.code}`.localeCompare(`${b.package}|${b.code}`),
);

const report = {
  schemaVersion: "changeimpact-license-audit@1",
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
    dependencies: sortedPackages.length,
    failures: failures.length,
    exceptions: exceptionPackages.length,
    skippedOptional: skippedOptional.length,
    byLicense,
  },
  exceptions: exceptionPackages,
  skippedOptional,
  failures,
  packages: sortedPackages,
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
