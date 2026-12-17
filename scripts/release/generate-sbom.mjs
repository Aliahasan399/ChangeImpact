#!/usr/bin/env node
/* global process */
/**
 * Generate a CycloneDX 1.6 SBOM for the CLI release closure from the
 * pnpm-lock-pinned installed dependency graph (no network access).
 *
 * - Workspace components are the ten release tarballs; each gets the
 *   tarball SHA-256 from cli-packages-manifest.json and a tarball property.
 * - External components come from installed node_modules (exact versions
 *   and licenses matching the audited dependency tree), with optional
 *   platform binaries present on the build platform.
 * - The dependency graph mirrors installed resolution per package context.
 * - Output ordering and serial identifier are derived from content, so the
 *   same installed tree produces byte-identical SBOM output across runs.
 *
 * Usage: node scripts/release/generate-sbom.mjs <tarballDir> [outputFile]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_CLOSURE, RELEASE_VERSION, sha256File } from "./cli-closure.mjs";
import {
  compareCodePoints,
  resolveProductionGraph,
} from "./dependency-graph.mjs";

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
const packageNames = new Set(manifest.packages.map((item) => item.name));

// Preflight every tarball and collect verified hashes.
const tarballInfo = new Map();
for (const item of manifest.packages) {
  if (item.version !== RELEASE_VERSION) {
    fail(`${item.name} manifest version mismatch`);
  }
  const fileName = path.basename(item.tarball);
  const source = path.join(tarDir, fileName);
  if (!existsSync(source)) {
    fail(`missing tarball ${fileName}`);
  }
  const bytes = statSync(source).size;
  const digest = sha256File(source);
  if (digest !== item.sha256 || bytes !== item.bytes) {
    fail(`checksum or size mismatch for ${fileName}`);
  }
  tarballInfo.set(item.name, { ...item, fileName });
}

const closureDirs = [];
for (const entry of CLI_CLOSURE) {
  const dir = path.join(root, entry.dir);
  if (!existsSync(path.join(dir, "package.json"))) {
    fail(`missing workspace package ${entry.name}`);
  }
  closureDirs.push(dir);
}

const graph = resolveProductionGraph(root, closureDirs);
if (graph.failures.length > 0) {
  fail(
    `could not resolve installed dependency graph: ${graph.failures
      .map((item) => `${item.package} (${item.code})`)
      .join(", ")}`,
  );
}

function encodePurl(name, version) {
  const encoded = name.startsWith("@")
    ? `%40${encodeURIComponent(name.slice(1)).replaceAll("%2F", "/")}`
    : encodeURIComponent(name);
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`;
}

function licenseChoice(expression) {
  const normalized = expression.replaceAll("(", " ").replaceAll(")", " ").replace(/\s+/gu, " ").trim();
  if (/^[A-Za-z0-9.-]+$/u.test(normalized)) {
    return [{ license: { id: normalized } }];
  }
  return [{ expression: normalized }];
}

const nodes = [...graph.nodes.values()].sort((a, b) => compareCodePoints(a.id, b.id));
const components = [];
const dependencies = [];

for (const node of nodes) {
  const workspaceInfo = node.workspace ? tarballInfo.get(node.name) : undefined;
  if (node.workspace && workspaceInfo === undefined) {
    fail(`workspace package ${node.name} is not in the closure manifest`);
  }
  const component = {
    type: "library",
    "bom-ref": node.id,
    ...(node.name.startsWith("@")
      ? { group: node.name.slice(0, node.name.indexOf("/")), name: node.name.slice(node.name.indexOf("/") + 1) }
      : { name: node.name }),
    version: node.version,
    licenses: licenseChoice(node.license),
    purl: encodePurl(node.name, node.version),
  };
  if (workspaceInfo !== undefined) {
    component.hashes = [{ alg: "SHA-256", content: workspaceInfo.sha256 }];
    component.properties = [
      { name: "cdx:changeimpact:tarball", value: workspaceInfo.fileName },
      { name: "cdx:changeimpact:closure", value: "cli" },
    ];
  }
  components.push(component);
  const deps = [...(graph.edges.get(node.id) ?? new Set())].sort(compareCodePoints);
  dependencies.push({ ref: node.id, dependsOn: deps });
}

const cliNode = nodes.find((node) => node.name === "@changeimpact/cli");
if (cliNode === undefined) {
  fail("CLI workspace component not found in closure graph");
}
const closureManifestHash = sha256File(manifestPath);
const serialSeed = JSON.stringify({
  version: RELEASE_VERSION,
  closureManifestHash,
  components: components.map((component) => [
    component["bom-ref"],
    component.version,
    component.hashes?.[0]?.content ?? null,
  ]),
});
const serialBytes = createHash("sha256").update(serialSeed).digest("hex").slice(0, 32);
const serialUuid = `${serialBytes.slice(0, 8)}-${serialBytes.slice(8, 12)}-${serialBytes.slice(12, 16)}-${serialBytes.slice(16, 20)}-${serialBytes.slice(20, 32)}`;

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.6",
  serialNumber: `urn:uuid:${serialUuid}`,
  version: 1,
  metadata: {
    tools: {
      components: [
        {
          type: "application",
          name: "changeimpact-sbom",
          version: RELEASE_VERSION,
        },
      ],
    },
    component: {
      type: "application",
      "bom-ref": `release:changeimpact-cli@${RELEASE_VERSION}`,
      name: "@changeimpact/cli",
      group: "@changeimpact",
      version: RELEASE_VERSION,
      licenses: [{ license: { id: "MIT" } }],
      purl: encodePurl("@changeimpact/cli", RELEASE_VERSION),
      properties: [
        { name: "cdx:changeimpact:release-version", value: RELEASE_VERSION },
        { name: "cdx:changeimpact:closure-manifest-sha256", value: closureManifestHash },
        { name: "cdx:changeimpact:build-platform", value: `${process.platform}-${process.arch}` },
      ],
    },
    properties: [
      { name: "cdx:changeimpact:closure-packages", value: String(packageNames.size) },
      { name: "cdx:changeimpact:generated-from", value: "pnpm-lock-installed-tree" },
    ],
  },
  components,
  dependencies: [
    {
      ref: `release:changeimpact-cli@${RELEASE_VERSION}`,
      dependsOn: [cliNode.id],
    },
    ...dependencies,
  ],
};

const text = `${JSON.stringify(sbom, null, 2)}\n`;
mkdirSync(path.dirname(outputFile), { recursive: true });
writeFileSync(outputFile, text, "utf8");
process.stdout.write(
  `${JSON.stringify({
    sbom: path.basename(outputFile),
    specVersion: sbom.specVersion,
    components: components.length,
    workspaceComponents: components.filter((component) => component.hashes !== undefined).length,
    externalComponents: components.filter((component) => component.hashes === undefined).length,
    platform: `${process.platform}-${process.arch}`,
    sha256: createHash("sha256").update(text).digest("hex"),
  })}\n`,
);
