#!/usr/bin/env node
/* global process */
/**
 * Verify packed CLI tarballs: publication closure, rewritten workspace
 * ranges, license/README presence, and absence of sources/tests/maps/secrets.
 *
 * Usage: node scripts/release/verify-cli-packages.mjs [tarballDir]
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLI_CLOSURE,
  PRIVATE_SERVER_PACKAGES,
  RELEASE_VERSION,
  sha256File,
  tarballFileName,
} from "./cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tarDir = path.resolve(root, process.argv[2] ?? "release-artifacts/cli");
const closureByName = new Map(CLI_CLOSURE.map((entry) => [entry.name, entry]));

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

function tar(args) {
  const result = spawnSync("tar", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    failures.push(`could not run tar: ${result.error.message}`);
    return "";
  }
  if (result.status !== 0) {
    failures.push(`tar ${args.join(" ")} failed: ${result.stderr ?? ""}`);
    return "";
  }
  return result.stdout ?? "";
}

function normalizedPackagePath(manifestPath) {
  return manifestPath.replace(/^\.\//u, "").replaceAll("\\", "/");
}

const actualTarballs = readdirSync(tarDir)
  .filter((name) => name.endsWith(".tgz"))
  .sort();
const expectedTarballs = CLI_CLOSURE.map((entry) => tarballFileName(entry.name))
  .sort();
check(
  JSON.stringify(actualTarballs) === JSON.stringify(expectedTarballs),
  `tarball set mismatch: expected ${expectedTarballs.join(", ")}, found ${actualTarballs.join(", ")}`,
);

const summary = [];
for (const entry of CLI_CLOSURE) {
  const fileName = tarballFileName(entry.name);
  const filePath = path.join(tarDir, fileName);
  if (!existsSync(filePath)) {
    failures.push(`${entry.name}: missing tarball ${fileName}`);
    continue;
  }
  const entries = tar(["-tf", filePath])
    .split(/\r?\n/u)
    .map((line) => line.trim().replaceAll("\\", "/"))
    .filter(Boolean);
  const entrySet = new Set(entries);
  check(entries.length > 0, `${entry.name}: empty tarball`);
  check(
    entries.every((item) => item.startsWith("package/") && !item.includes("../")),
    `${entry.name}: tarball contains entries outside package/`,
  );

  const manifestText = tar(["-xOf", filePath, "package/package.json"]);
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    failures.push(`${entry.name}: package.json in tarball is not valid JSON`);
    continue;
  }
  check(manifest.name === entry.name, `${entry.name}: manifest name is ${manifest.name}`);
  check(
    manifest.version === RELEASE_VERSION,
    `${entry.name}: version ${manifest.version} is not ${RELEASE_VERSION}`,
  );
  check(manifest.license === "MIT", `${entry.name}: missing MIT license field`);
  check(manifest.private !== true, `${entry.name}: tarball manifest is marked private`);
  check(
    manifest.publishConfig?.access === "public",
    `${entry.name}: publishConfig.access must be public`,
  );
  check(
    manifest.engines?.node === ">=24",
    `${entry.name}: engines.node must declare >=24`,
  );
  check(
    entrySet.has("package/LICENSE"),
    `${entry.name}: LICENSE file is not packed`,
  );
  const licenseText = entrySet.has("package/LICENSE")
    ? tar(["-xOf", filePath, "package/LICENSE"])
    : "";
  check(
    licenseText.includes("MIT License"),
    `${entry.name}: packed LICENSE is not the MIT license`,
  );

  const deps = Object.entries(manifest.dependencies ?? {});
  for (const [depName, range] of deps) {
    check(
      typeof range === "string" && !range.includes("workspace:"),
      `${entry.name}: dependency ${depName} still uses workspace protocol (${String(range)})`,
    );
    if (depName.startsWith("@changeimpact/")) {
      check(
        closureByName.has(depName),
        `${entry.name}: depends on ${depName}, which is outside the CLI closure`,
      );
      check(
        range === RELEASE_VERSION,
        `${entry.name}: workspace dependency ${depName} must be pinned to ${RELEASE_VERSION}, found ${String(range)}`,
      );
    }
  }
  for (const privateName of PRIVATE_SERVER_PACKAGES) {
    check(
      !(privateName in (manifest.dependencies ?? {})) &&
        !(privateName in (manifest.optionalDependencies ?? {})),
      `${entry.name}: must not depend on private server package ${privateName}`,
    );
  }

  const main = normalizedPackagePath(manifest.main ?? "");
  check(entrySet.has(`package/${main}`), `${entry.name}: main entry package/${main} is missing`);
  if (typeof manifest.types === "string") {
    const types = normalizedPackagePath(manifest.types);
    check(entrySet.has(`package/${types}`), `${entry.name}: types entry package/${types} is missing`);
  }
  for (const required of entry.requiredFiles) {
    check(
      entrySet.has(`package/${required}`),
      `${entry.name}: required file package/${required} is missing`,
    );
  }
  if (entry.name === "@changeimpact/cli") {
    check(entrySet.has("package/README.md"), "CLI: README.md is not packed");
    const bin = manifest.bin?.changeimpact;
    check(typeof bin === "string", "CLI: bin.changeimpact is missing");
    if (typeof bin === "string") {
      const binPath = normalizedPackagePath(bin);
      check(entrySet.has(`package/${binPath}`), `CLI: bin target package/${binPath} is missing`);
      const firstLine = tar(["-xOf", filePath, `package/${binPath}`]).split(/\r?\n/u)[0];
      check(
        firstLine === "#!/usr/bin/env node",
        "CLI: bin target must start with a node shebang",
      );
    }
  }

  const forbidden = [
    [/^package\/(src|test|tests)\//u, "sources/tests"],
    [/\.test\.[cm]?[jt]sx?$/u, "test file"],
    [/\.tsbuildinfo$/u, "tsbuildinfo"],
    [/\.map$/u, "source map"],
    [/(^|\/)\.env(\.|$)/u, "environment file"],
    [/(^|\/)node_modules\//u, "node_modules"],
    [/(^|\/)secrets?\//u, "secrets directory"],
  ];
  for (const item of entries) {
    if (item.endsWith("/")) continue;
    for (const [pattern, label] of forbidden) {
      check(!pattern.test(item), `${entry.name}: tarball contains forbidden ${label}: ${item}`);
    }
  }

  summary.push({
    name: entry.name,
    version: manifest.version,
    tarball: fileName,
    bytes: statSync(filePath).size,
    sha256: sha256File(filePath),
  });
}

const manifestPath = path.join(tarDir, "cli-packages-manifest.json");
if (existsSync(manifestPath)) {
  const packed = JSON.parse(readFileSync(manifestPath, "utf8"));
  check(packed.version === RELEASE_VERSION, "manifest version mismatch");
  check(
    Array.isArray(packed.packages) && packed.packages.length === CLI_CLOSURE.length,
    "manifest package count mismatch",
  );
  const packedByName = new Map((packed.packages ?? []).map((item) => [item.name, item]));
  for (const item of summary) {
    const recorded = packedByName.get(item.name);
    check(recorded !== undefined, `manifest missing ${item.name}`);
    if (recorded !== undefined) {
      check(recorded.sha256 === item.sha256, `manifest sha256 mismatch for ${item.name}`);
      check(recorded.bytes === item.bytes, `manifest size mismatch for ${item.name}`);
    }
  }
} else {
  failures.push("cli-packages-manifest.json is missing from the tarball directory");
}

if (failures.length > 0) {
  process.stderr.write(`verify-cli-packages: ${failures.length} failure(s)\n`);
  for (const failure of failures) process.stderr.write(`- ${failure}\n`);
  process.exit(1);
}

process.stdout.write(
  `${JSON.stringify(
    {
      verified: true,
      version: RELEASE_VERSION,
      packages: summary,
      totalBytes: summary.reduce((total, item) => total + item.bytes, 0),
    },
    null,
    2,
  )}\n`,
);
