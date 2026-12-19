import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_CLOSURE,
  RELEASE_VERSION,
  tarballFileName,
} from "../scripts/release/cli-closure.mjs";
import {
  EXPECTED_MANIFEST_SCHEMA_VERSION,
  EXPECTED_NODE_MAJOR,
  EXPECTED_NPM_VERSION,
  EXPECTED_PACKAGE_SHA256,
  EXPECTED_PLACEHOLDER_VERSION,
  EXPECTED_PROVENANCE_IDENTITY_URI,
  EXPECTED_PROVENANCE_ISSUER,
  EXPECTED_RELEASE_ASSET_INTEGRITY,
  EXPECTED_RELEASE_ASSETS,
  EXPECTED_RELEASE_COMMIT,
  EXPECTED_RELEASE_ID,
  EXPECTED_RELEASE_TAG,
  EXPECTED_REPOSITORY,
  EXPECTED_REPOSITORY_URL,
  EXPECTED_TAG_OBJECT_SHA,
  ORIGINAL_BUILD_RUN_ID,
  PROVENANCE_DISTINCTION_STATEMENT,
  PUBLIC_REGISTRY_URL,
  PUBLISH_ORDER,
  PUBLISH_VISIBILITY_INITIAL_DELAY_MS,
  PUBLISH_VISIBILITY_MAX_DELAY_MS,
  PUBLISH_VISIBILITY_TIMEOUT_MS,
  RELEASE_IDENTITY_API_PATHS,
  createSubprocessEnv,
  defaultProcessRunner,
  generateProvenanceSummary,
  parseCliArgs,
  parseTarBuffer,
  parseVisibilityTimeoutMs,
  planRegistryPublications,
  publishExistingRelease,
  readPackageManifestFromTarball,
  sha1Hex,
  sha256Hex,
  sha512Hex,
  sha512Sri,
  validateCliEnvironment,
  validateExistingReleaseAssets,
  verifyChecksumsFile,
  verifyNpmProvenance,
  verifyPublishedPackage,
  verifyReleaseIdentity,
  verifyRuntime,
} from "../scripts/release/publish-existing-release.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = { nodeVersion: "24.24.0", npmVersion: EXPECTED_NPM_VERSION } as const;
const publishWorkflowRunUrl =
  "https://github.com/Aliahasan399/ChangeImpact/actions/runs/77777777777";
const publishSourceCommit = "0123456789abcdef0123456789abcdef01234567";

const tempDirs: string[] = [];
const activeRegistries: MockRegistry[] = [];

afterEach(async () => {
  for (const registry of activeRegistries.splice(0).reverse()) {
    await registry.close();
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "changeimpact-publish-existing-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(relativePath: string): JsonRecord {
  const parsed: unknown = JSON.parse(
    readFileSync(path.join(repoRoot, relativePath), "utf8"),
  );
  if (!isRecord(parsed)) throw new Error(`${relativePath} is not a JSON object`);
  return parsed;
}

// ---------------------------------------------------------------------------
// Deterministic synthetic release fixture (pure Node tar + gzip writer)
// ---------------------------------------------------------------------------

const MIT_LICENSE = [
  "MIT License",
  "",
  "Copyright (c) 2026 ChangeImpact contributors",
  "",
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
  "",
].join("\n");

interface TarEntry {
  path: string;
  content: string | Buffer;
  mode?: number;
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function createTarHeader(name: string, size: number, mode: number): Buffer {
  if (Buffer.byteLength(name, "utf8") > 99) {
    throw new Error(`fixture tar entry path is too long for a ustar name: ${name}`);
  }
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  writeTarOctal(header, 100, 8, mode);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, size);
  writeTarOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeTarOctal(header, 329, 8, 0);
  writeTarOctal(header, 337, 8, 0);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function createSyntheticTarball(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of [...entries].sort((left, right) => left.path.localeCompare(right.path))) {
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    blocks.push(createTarHeader(`package/${entry.path}`, content.length, entry.mode ?? 0o644));
    blocks.push(content);
    const padding = (512 - (content.length % 512)) % 512;
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

interface FixtureManifestOverride {
  name?: string;
  version?: string;
}

interface FixtureOptions {
  manifestOverrides?: Record<string, FixtureManifestOverride>;
}

interface ReleaseAssetDescriptor {
  name: string;
  url: string;
  size: number;
  digest: string;
}

interface ReleaseFixture {
  dir: string;
  expectedReleaseAssets: string[];
  expectedAssetIntegrity: Record<string, { bytes: number; sha256: string }>;
  expectedPackageSha256: Record<string, string>;
  assetsByUrl: Map<string, Buffer>;
  releaseAssets: ReleaseAssetDescriptor[];
  manifest: {
    schemaVersion: string;
    version: string;
    packages: Array<{
      name: string;
      version: string;
      tarball: string;
      bytes: number;
      sha256: string;
    }>;
  };
  tarballsByFile: Map<string, Buffer>;
}

function rewriteDependencies(dependencies: unknown): Record<string, string> | undefined {
  if (!isRecord(dependencies)) return undefined;
  const rewritten: Record<string, string> = {};
  for (const [name, range] of Object.entries(dependencies)) {
    if (typeof range !== "string") throw new Error(`unexpected dependency range for ${name}`);
    rewritten[name] = name.startsWith("@changeimpact/") ? RELEASE_VERSION : range;
  }
  return Object.keys(rewritten).length === 0 ? undefined : rewritten;
}

function buildTarballEntries(
  entry: (typeof CLI_CLOSURE)[number],
  manifest: JsonRecord,
): TarEntry[] {
  const entries: TarEntry[] = [
    { path: "package.json", content: `${JSON.stringify(manifest, null, 2)}\n` },
    { path: "LICENSE", content: MIT_LICENSE },
    { path: "dist/index.js", content: "export const fixture = true;\n" },
    { path: "dist/index.d.ts", content: "export declare const fixture: boolean;\n" },
  ];
  if (entry.name === "@changeimpact/core") {
    entries.push({ path: "dist/api.js", content: "export const api = true;\n" });
  }
  if (entry.name === "@changeimpact/postgres-store") {
    entries.push(
      {
        path: "dist/generated/client/client.js",
        content: "export const generatedClient = true;\n",
      },
      {
        path: "dist/generated/client/internal/class.js",
        content: "export class GeneratedClientClass {}\n",
      },
    );
  }
  if (entry.name === "@changeimpact/cli") {
    const binIndex = entries.findIndex((item) => item.path === "dist/index.js");
    entries[binIndex] = {
      path: "dist/index.js",
      content: '#!/usr/bin/env node\nprocess.stdout.write("changeimpact synthetic fixture\\n");\n',
      mode: 0o755,
    };
    entries.push({
      path: "README.md",
      content: "# ChangeImpact CLI\n\nSynthetic tarball fixture for publication tests.\n",
    });
  }
  return entries;
}

function buildReleaseFixture(options: FixtureOptions = {}): ReleaseFixture {
  const dir = makeTempDir("changeimpact-release-fixture-");
  const tarballsByFile = new Map<string, Buffer>();
  const expectedPackageSha256: Record<string, string> = {};
  const manifestPackages: ReleaseFixture["manifest"]["packages"] = [];

  for (const entry of CLI_CLOSURE) {
    const realManifest = readJson(path.join(entry.dir, "package.json"));
    const override = options.manifestOverrides?.[entry.name] ?? {};
    const dependencies = rewriteDependencies(realManifest.dependencies);
    const manifest: JsonRecord = {
      name: override.name ?? entry.name,
      version: override.version ?? RELEASE_VERSION,
      description: `Synthetic fixture for ${entry.name}`,
      license: "MIT",
      publishConfig: { access: "public" },
      engines: { node: ">=24" },
      repository: {
        type: "git",
        url: EXPECTED_REPOSITORY_URL,
        directory: entry.dir,
      },
      main: "./dist/index.js",
      types: "./dist/index.d.ts",
      files: ["dist", "!dist/**/*.map", "!dist/.tsbuildinfo"],
      ...(dependencies === undefined ? {} : { dependencies }),
      ...(entry.name === "@changeimpact/cli"
        ? { bin: { changeimpact: "./dist/index.js" } }
        : {}),
    };
    const tarball = createSyntheticTarball(buildTarballEntries(entry, manifest));
    const file = tarballFileName(entry.name);
    writeFileSync(path.join(dir, file), tarball);
    tarballsByFile.set(file, tarball);
    const sha256 = sha256Hex(tarball);
    expectedPackageSha256[entry.name] = sha256;
    manifestPackages.push({
      name: entry.name,
      version: RELEASE_VERSION,
      tarball: file,
      bytes: tarball.length,
      sha256,
    });
  }

  const manifest: ReleaseFixture["manifest"] = {
    schemaVersion: EXPECTED_MANIFEST_SCHEMA_VERSION,
    version: RELEASE_VERSION,
    packages: manifestPackages,
  };
  writeFileSync(
    path.join(dir, "cli-packages-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(dir, "license-report.json"),
    `${JSON.stringify(
      { schemaVersion: "changeimpact-license-report@1.0", packages: [] },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(dir, "changeimpact-cli-1.0.0.cdx.json"),
    `${JSON.stringify(
      { bomFormat: "CycloneDX", specVersion: "1.6", version: 1, components: [] },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const nonSelfNames = [...EXPECTED_RELEASE_ASSETS]
    .filter((name) => name !== "SHA256SUMS")
    .sort();
  const checksumLines = nonSelfNames.map((name) => {
    const bytes = readFileSync(path.join(dir, name));
    return `${sha256Hex(bytes)}  ${name}`;
  });
  writeFileSync(path.join(dir, "SHA256SUMS"), `${checksumLines.join("\n")}\n`, "utf8");

  const actualFiles = readdirSync(dir).sort();
  const expectedNames = [...EXPECTED_RELEASE_ASSETS].sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedNames)) {
    throw new Error(
      `fixture inventory mismatch: expected ${expectedNames.join(", ")}, found ${actualFiles.join(", ")}`,
    );
  }

  const expectedAssetIntegrity: Record<string, { bytes: number; sha256: string }> = {};
  const assetsByUrl = new Map<string, Buffer>();
  const releaseAssets: ReleaseAssetDescriptor[] = [];
  for (const [index, name] of EXPECTED_RELEASE_ASSETS.entries()) {
    const bytes = readFileSync(path.join(dir, name));
    const sha256 = sha256Hex(bytes);
    expectedAssetIntegrity[name] = { bytes: bytes.length, sha256 };
    const url = `https://api.github.com/repos/${EXPECTED_REPOSITORY}/releases/assets/${9000 + index}`;
    assetsByUrl.set(url, bytes);
    releaseAssets.push({
      name,
      url,
      size: bytes.length,
      digest: `sha256:${sha256}`,
    });
  }

  return {
    dir,
    expectedReleaseAssets: [...EXPECTED_RELEASE_ASSETS],
    expectedAssetIntegrity,
    expectedPackageSha256,
    assetsByUrl,
    releaseAssets,
    manifest,
    tarballsByFile,
  };
}

// ---------------------------------------------------------------------------
// Stub GitHub API client backed by fixture bytes
// ---------------------------------------------------------------------------

interface StubGitHubOverrides {
  release?: JsonRecord;
  tagRef?: { ref?: unknown; object?: { type?: unknown; sha?: unknown } };
  tagObject?: { tag?: unknown; object?: { type?: unknown; sha?: unknown } };
  assets?: ReleaseAssetDescriptor[];
}

interface StubGitHubClient {
  getJson(apiPath: string): Promise<unknown>;
  downloadAsset(url: string): Promise<Buffer>;
}

function createStubGitHubClient(fixture: ReleaseFixture, overrides: StubGitHubOverrides = {}) {
  const releaseAssets = (overrides.assets ?? fixture.releaseAssets).map((asset) => ({
    ...asset,
  }));
  const release: JsonRecord = {
    id: EXPECTED_RELEASE_ID,
    tag_name: EXPECTED_RELEASE_TAG,
    draft: false,
    prerelease: false,
    target_commitish: "main",
    ...(overrides.release ?? {}),
    assets: releaseAssets,
  };
  const tagRef = {
    ref:
      overrides.tagRef?.ref === undefined
        ? `refs/tags/${EXPECTED_RELEASE_TAG}`
        : overrides.tagRef.ref,
    object: {
      type: overrides.tagRef?.object?.type === undefined ? "tag" : overrides.tagRef.object.type,
      sha:
        overrides.tagRef?.object?.sha === undefined
          ? EXPECTED_TAG_OBJECT_SHA
          : overrides.tagRef.object.sha,
    },
  };
  const tagObject = {
    tag:
      overrides.tagObject?.tag === undefined
        ? EXPECTED_RELEASE_TAG
        : overrides.tagObject.tag,
    object: {
      type:
        overrides.tagObject?.object?.type === undefined
          ? "commit"
          : overrides.tagObject.object.type,
      sha:
        overrides.tagObject?.object?.sha === undefined
          ? EXPECTED_RELEASE_COMMIT
          : overrides.tagObject.object.sha,
    },
  };
  const calls = {
    getJson: [] as string[],
    downloadAsset: [] as string[],
  };
  const client: StubGitHubClient = {
    async getJson(apiPath: string): Promise<unknown> {
      calls.getJson.push(apiPath);
      if (apiPath === RELEASE_IDENTITY_API_PATHS.release) {
        return { ...release, assets: releaseAssets.map((asset) => ({ ...asset })) };
      }
      if (apiPath === RELEASE_IDENTITY_API_PATHS.tagRef) {
        return { ...tagRef, object: { ...tagRef.object } };
      }
      if (apiPath === RELEASE_IDENTITY_API_PATHS.tagObject) {
        return { ...tagObject, object: { ...tagObject.object } };
      }
      throw new Error(`unexpected GitHub API path: ${apiPath}`);
    },
    async downloadAsset(url: string): Promise<Buffer> {
      calls.downloadAsset.push(url);
      const bytes = fixture.assetsByUrl.get(url);
      if (bytes === undefined) {
        throw new Error(`stub GitHub client has no bytes for asset URL: ${url}`);
      }
      return Buffer.from(bytes);
    },
  };
  return { client, calls, release, tagRef, tagObject };
}

// ---------------------------------------------------------------------------
// Localhost-only mock npm registry (127.0.0.1, ephemeral port)
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "content-type": "application/json" };

interface MockPackageState {
  name: string;
  "dist-tags": Record<string, string>;
  versions: Record<string, JsonRecord>;
}

interface MockUploadRecord {
  name: string;
  version: string;
  bytes: Buffer;
  sha256: string;
  integrity: string;
  shasum: string;
  tarballUrl: string;
  attestationUrl: string;
  attachmentKey: string;
}

interface MockRequestRecord {
  method: string;
  url: string;
  hostname: string;
}

interface SeedReleaseOptions {
  version?: string;
  integrity?: string;
  shasum?: string;
  tarballUrl?: string;
  latest?: string;
  attestations?: unknown;
  includeAttestations?: boolean;
}

interface MockAttestationEndpoint {
  status: number;
  body: JsonRecord;
}

type MockFaultKind = "packument" | "tarball" | "attestation";

interface MockRegistryFault {
  kind: MockFaultKind;
  packageName: string;
  version?: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string | Buffer;
  whenUploadsAtLeast?: number;
  times?: number;
}

interface MockRegistry {
  url: string;
  origin: string;
  requests: MockRequestRecord[];
  uploads: MockUploadRecord[];
  packages: Map<string, MockPackageState>;
  seedPlaceholder(name: string): void;
  seedRelease(name: string, bytes: Buffer, options?: SeedReleaseOptions): MockUploadRecord;
  seedRawVersion(
    name: string,
    version: string,
    metadata: JsonRecord,
    latest?: string,
  ): void;
  setAttestationEndpoint(url: string, endpoint: MockAttestationEndpoint): void;
  addFault(fault: MockRegistryFault): void;
  clearFaults(): void;
  close(): Promise<void>;
}

function npmRegistryPurl(name: string, version: string): string {
  return `pkg:npm/${encodeURIComponent(name).replace(/%2F/giu, "/")}@${version}`;
}

function buildSigstoreBundle(statement: JsonRecord): JsonRecord {
  return {
    mediaType: "application/vnd.dev.sigstore.bundle+json;version=0.2",
    verificationMaterial: {
      publicKey: { hint: "SHA256:mock-local-provenance-key" },
      tlogEntries: [],
    },
    dsseEnvelope: {
      payload: Buffer.from(JSON.stringify(statement), "utf8").toString("base64"),
      payloadType: "application/vnd.in-toto+json",
      signatures: [
        {
          sig: Buffer.from("mock-local-signature", "utf8").toString("base64"),
          keyid: "",
        },
      ],
    },
  };
}

function buildProvenanceAttestationResponse(
  name: string,
  version: string,
  bytes: Buffer,
): JsonRecord {
  const subjectName = npmRegistryPurl(name, version);
  const subjectDigest = { sha512: sha512Hex(bytes) };
  const publishStatement: JsonRecord = {
    _type: "https://in-toto.io/Statement/v0.1",
    subject: [{ name: subjectName, digest: subjectDigest }],
    predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
    predicate: { name, version, registry: "http://127.0.0.1" },
  };
  const slsaStatement: JsonRecord = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: subjectName, digest: subjectDigest }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            ref: "refs/heads/main",
            repository: "https://github.com/Aliahasan399/ChangeImpact",
            path: ".github/workflows/release.yml",
          },
        },
        internalParameters: { github: { event_name: "workflow_dispatch" } },
        resolvedDependencies: [],
      },
      runDetails: {
        builder: { id: "https://github.com/actions/runner/github-hosted" },
        metadata: {},
      },
    },
  };
  return {
    attestations: [
      {
        predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
        bundle: buildSigstoreBundle(publishStatement),
      },
      {
        predicateType: "https://slsa.dev/provenance/v1",
        bundle: buildSigstoreBundle(slsaStatement),
      },
    ],
  };
}

function packageNameFromDecodedPath(decodedPath: string): string | null {
  const match = /^\/@changeimpact\/([a-z0-9][a-z0-9._-]*)\/?$/u.exec(decodedPath);
  return match === null ? null : `@changeimpact/${match[1]}`;
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.writeHead(statusCode, JSON_HEADERS);
  response.end(JSON.stringify(payload));
}

async function startMockRegistry(): Promise<MockRegistry> {
  const packages = new Map<string, MockPackageState>();
  const tarballs = new Map<string, Buffer>();
  const attestationResponses = new Map<string, MockAttestationEndpoint>();
  const requests: MockRequestRecord[] = [];
  const uploads: MockUploadRecord[] = [];
  const faults: Array<MockRegistryFault & { remaining: number }> = [];
  let baseUrl = "";

  function ensureState(name: string): MockPackageState {
    let state = packages.get(name);
    if (state === undefined) {
      state = { name, "dist-tags": {}, versions: {} };
      packages.set(name, state);
    }
    return state;
  }

  function tarballUrl(name: string, version: string): string {
    return `${baseUrl}/tarballs/${encodeURIComponent(name)}/${version}.tgz`;
  }

  function storeVersion(
    name: string,
    version: string,
    bytes: Buffer,
    options: {
      bodyVersionMetadata?: JsonRecord;
      integrity?: string;
      shasum?: string;
      tarballUrlOverride?: string;
      latest?: string;
      attestations?: unknown;
      includeAttestations?: boolean;
      attachmentKey?: string;
    } = {},
  ): MockUploadRecord {
    const state = ensureState(name);
    const storedBytes = Buffer.from(bytes);
    const sha256 = sha256Hex(storedBytes);
    const integrity = options.integrity ?? sha512Sri(storedBytes);
    const shasum = options.shasum ?? sha1Hex(storedBytes);
    const tarballPath = `/tarballs/${encodeURIComponent(name)}/${version}.tgz`;
    tarballs.set(decodeURIComponent(tarballPath), storedBytes);
    const resolvedTarballUrl = options.tarballUrlOverride ?? tarballUrl(name, version);
    const attestationPath = `/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`;
    const attestationUrl = `${baseUrl}${attestationPath}`;
    const dist: JsonRecord = {
      integrity,
      shasum,
      tarball: resolvedTarballUrl,
    };
    if (options.attestations !== undefined) {
      dist.attestations = options.attestations;
    } else if (options.includeAttestations !== false) {
      dist.attestations = {
        url: attestationUrl,
        provenance: {
          predicateType: "https://slsa.dev/provenance/v1",
        },
      };
      attestationResponses.set(attestationPath, {
        status: 200,
        body: buildProvenanceAttestationResponse(name, version, storedBytes),
      });
    }
    const baseMetadata: JsonRecord =
      options.bodyVersionMetadata === undefined ? {} : structuredClone(options.bodyVersionMetadata);
    const baseDist = isRecord(baseMetadata.dist) ? baseMetadata.dist : {};
    const metadata: JsonRecord = {
      ...baseMetadata,
      name,
      version,
      dist: { ...baseDist, ...dist },
    };
    state.versions[version] = metadata;
    state["dist-tags"] = {
      ...state["dist-tags"],
      latest: options.latest ?? version,
    };
    return {
      name,
      version,
      bytes: storedBytes,
      sha256,
      integrity,
      shasum,
      tarballUrl: resolvedTarballUrl,
      attestationUrl,
      attachmentKey: options.attachmentKey ?? `${name}-${version}.tgz`,
    };
  }

  function matchesFault(
    fault: MockRegistryFault,
    decodedPath: string,
    parsedUrl: URL,
  ): boolean {
    if ((fault.whenUploadsAtLeast ?? 0) > uploads.length) return false;
    if (fault.kind === "packument") {
      return packageNameFromDecodedPath(decodedPath) === fault.packageName;
    }
    if (fault.kind === "tarball") {
      const prefix = `/tarballs/${encodeURIComponent(fault.packageName)}/`;
      if (!parsedUrl.pathname.startsWith(prefix)) return false;
      if (
        fault.version !== undefined &&
        parsedUrl.pathname !== `${prefix}${fault.version}.tgz`
      ) {
        return false;
      }
      return true;
    }
    if (fault.kind === "attestation") {
      if (!decodedPath.startsWith("/-/npm/v1/attestations/")) return false;
      return (
        decodedPath ===
        `/-/npm/v1/attestations/${fault.packageName}@${fault.version ?? RELEASE_VERSION}`
      );
    }
    return false;
  }

  function consumeFault(decodedPath: string, parsedUrl: URL) {
    for (const fault of faults) {
      if (fault.remaining <= 0) continue;
      if (!matchesFault(fault, decodedPath, parsedUrl)) continue;
      if (fault.remaining !== Number.POSITIVE_INFINITY) fault.remaining -= 1;
      return fault;
    }
    return undefined;
  }

  function sendFault(
    response: ServerResponse,
    fault: MockRegistryFault,
  ): void {
    const headers: Record<string, string> = { ...(fault.headers ?? {}) };
    const hasContentType = Object.keys(headers).some(
      (name) => name.toLowerCase() === "content-type",
    );
    if (fault.rawBody !== undefined) {
      if (!hasContentType) headers["content-type"] = "application/json";
      response.writeHead(fault.status, headers);
      response.end(fault.rawBody);
      return;
    }
    if (fault.body !== undefined) {
      if (!hasContentType) headers["content-type"] = "application/json";
      response.writeHead(fault.status, headers);
      response.end(JSON.stringify(fault.body));
      return;
    }
    response.writeHead(fault.status, headers);
    response.end();
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const parsedUrl = new URL(request.url ?? "/", baseUrl || "http://127.0.0.1");
    requests.push({ method, url: parsedUrl.toString(), hostname: parsedUrl.hostname });
    const decodedPath = decodeURIComponent(parsedUrl.pathname);

    if (method === "GET") {
      const fault = consumeFault(decodedPath, parsedUrl);
      if (fault !== undefined) {
        sendFault(response, fault);
        return;
      }
      const attestationEndpoint = attestationResponses.get(parsedUrl.pathname);
      if (attestationEndpoint !== undefined) {
        sendJson(response, attestationEndpoint.status, attestationEndpoint.body);
        return;
      }
      if (decodedPath === "/-/ping") {
        sendJson(response, 200, {});
        return;
      }
      const packageName = packageNameFromDecodedPath(decodedPath);
      if (packageName !== null) {
        const state = packages.get(packageName);
        if (state === undefined) {
          sendJson(response, 404, { error: "Not found" });
          return;
        }
        sendJson(response, 200, {
          name: state.name,
          "dist-tags": { ...state["dist-tags"] },
          versions: structuredClone(state.versions),
        });
        return;
      }
      const bytes = tarballs.get(decodedPath);
      if (bytes !== undefined) {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(bytes.length),
        });
        response.end(bytes);
        return;
      }
      sendJson(response, 404, { error: "Not found" });
      return;
    }

    if (method === "PUT") {
      const packageName = packageNameFromDecodedPath(decodedPath);
      if (packageName === null) {
        sendJson(response, 404, { error: "Not found" });
        return;
      }
      let rawBody = await readRequestBody(request);
      const contentEncoding = String(request.headers["content-encoding"] ?? "").toLowerCase();
      if (contentEncoding.includes("gzip")) rawBody = gunzipSync(rawBody);
      let body: unknown;
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        sendJson(response, 400, { error: "Invalid JSON body" });
        return;
      }
      if (!isRecord(body)) {
        sendJson(response, 400, { error: "Publish body must be an object" });
        return;
      }
      const attachments = body._attachments;
      if (!isRecord(attachments)) {
        sendJson(response, 400, { error: "Publish body is missing _attachments" });
        return;
      }
      const attachmentEntries = Object.entries(attachments).filter(
        (entry): entry is [string, JsonRecord] =>
          isRecord(entry[1]) && typeof entry[1].data === "string",
      );
      if (attachmentEntries.length === 0) {
        sendJson(response, 400, { error: "Publish body has no attachment data" });
        return;
      }
      const lastAttachment = attachmentEntries[attachmentEntries.length - 1];
      if (lastAttachment === undefined) throw new Error("unreachable attachment");
      const [attachmentKey, attachment] = lastAttachment;
      const bytes = Buffer.from(attachment.data as string, "base64");
      const bodyVersions = isRecord(body.versions) ? body.versions : {};
      let version: string | undefined;
      for (const candidate of Object.keys(bodyVersions)) {
        if (attachmentKey === `${packageName}-${candidate}.tgz` || attachmentKey.endsWith(`-${candidate}.tgz`)) {
          version = candidate;
          break;
        }
      }
      if (version === undefined) {
        const match = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/u.exec(attachmentKey);
        if (match !== null) version = match[1];
      }
      if (version === undefined && typeof body.version === "string") version = body.version;
      if (version === undefined && isRecord(body["dist-tags"]) && typeof body["dist-tags"].latest === "string") {
        version = body["dist-tags"].latest;
      }
      if (version === undefined) {
        sendJson(response, 400, { error: "Unable to determine published version" });
        return;
      }
      const bodyVersionMetadata = isRecord(bodyVersions[version])
        ? (bodyVersions[version] as JsonRecord)
        : undefined;
      const record = storeVersion(packageName, version, bytes, {
        ...(bodyVersionMetadata === undefined ? {} : { bodyVersionMetadata }),
        latest: version,
        attachmentKey,
      });
      uploads.push(record);
      sendJson(response, 201, { ok: true, id: packageName, rev: `mock-${uploads.length}` });
      return;
    }

    sendJson(response, 404, { error: "Not found" });
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      } else {
        response.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock registry failed to bind a TCP port");
  }
  if (address.address !== "127.0.0.1") {
    throw new Error(`mock registry must bind to 127.0.0.1, found ${address.address}`);
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
  const origin = baseUrl;

  const registry: MockRegistry = {
    url: origin,
    origin,
    requests,
    uploads,
    packages,
    seedPlaceholder(name: string): void {
      const state = ensureState(name);
      state.versions[EXPECTED_PLACEHOLDER_VERSION] = {
        name,
        version: EXPECTED_PLACEHOLDER_VERSION,
        dist: {
          tarball: tarballUrl(name, EXPECTED_PLACEHOLDER_VERSION),
        },
      };
      state["dist-tags"].latest = EXPECTED_PLACEHOLDER_VERSION;
    },
    seedRelease(name: string, bytes: Buffer, options: SeedReleaseOptions = {}): MockUploadRecord {
      const version = options.version ?? RELEASE_VERSION;
      return storeVersion(name, version, bytes, {
        ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
        ...(options.shasum === undefined ? {} : { shasum: options.shasum }),
        ...(options.tarballUrl === undefined ? {} : { tarballUrlOverride: options.tarballUrl }),
        ...(options.latest === undefined ? {} : { latest: options.latest }),
        ...(options.attestations === undefined ? {} : { attestations: options.attestations }),
        ...(options.includeAttestations === undefined
          ? {}
          : { includeAttestations: options.includeAttestations }),
      });
    },
    seedRawVersion(
      name: string,
      version: string,
      metadata: JsonRecord,
      latest?: string,
    ): void {
      const state = ensureState(name);
      state.versions[version] = structuredClone(metadata);
      if (latest !== undefined) {
        state["dist-tags"].latest = latest;
      } else if (state["dist-tags"].latest === undefined) {
        state["dist-tags"].latest = version;
      }
    },
    setAttestationEndpoint(url: string, endpoint: MockAttestationEndpoint): void {
      const parsed = new URL(url);
      if (parsed.origin !== origin) {
        throw new Error(`mock attestation endpoint must be on mock registry origin: ${url}`);
      }
      attestationResponses.set(parsed.pathname, {
        status: endpoint.status,
        body: structuredClone(endpoint.body),
      });
    },
    addFault(fault: MockRegistryFault): void {
      const times = fault.times ?? 1;
      if (
        times <= 0 ||
        (!Number.isInteger(times) && times !== Number.POSITIVE_INFINITY)
      ) {
        throw new Error(`invalid mock fault times: ${String(times)}`);
      }
      faults.push({
        ...fault,
        ...(fault.headers === undefined ? {} : { headers: { ...fault.headers } }),
        ...(fault.body === undefined ? {} : { body: structuredClone(fault.body) }),
        ...(fault.rawBody === undefined
          ? {}
          : {
              rawBody: Buffer.isBuffer(fault.rawBody)
                ? Buffer.from(fault.rawBody)
                : String(fault.rawBody),
            }),
        remaining: times,
      });
    },
    clearFaults(): void {
      faults.splice(0);
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
        server.closeAllConnections();
      });
    },
  };
  activeRegistries.push(registry);
  return registry;
}

// ---------------------------------------------------------------------------
// Localhost-only fetch wrapper and simulated npm publish runner
// ---------------------------------------------------------------------------

interface LocalhostFetch {
  (url: string, init?: RequestInit): Promise<Response>;
  recordedUrls: string[];
  origins(): string[];
  hostnames(): string[];
}

function createLocalhostFetch(registry: MockRegistry): LocalhostFetch {
  const allowedOrigin = registry.origin;
  const recordedUrls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    recordedUrls.push(parsed.toString());
    if (parsed.hostname !== "127.0.0.1" || parsed.origin !== allowedOrigin) {
      throw new Error(`refusing non-localhost request in test: ${parsed.toString()}`);
    }
    return await fetch(parsed.toString(), init);
  };
  return Object.assign(fetchImpl, {
    recordedUrls,
    origins: () => [...new Set(recordedUrls.map((url) => new URL(url).origin))],
    hostnames: () => [...new Set(recordedUrls.map((url) => new URL(url).hostname))],
  });
}

interface NpmRunnerCall {
  command: string;
  args: string[];
  cwd: string | undefined;
  shell: boolean | undefined;
  env: Record<string, string | undefined>;
}

async function simulateNpmPublish(options: {
  command: string;
  args: string[];
  registry: MockRegistry;
  fetchImpl: LocalhostFetch;
  failOnPackage: string | null;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { command, args, registry, fetchImpl, failOnPackage } = options;
  if (command !== "npm") throw new Error(`unexpected process command: ${command}`);
  const [subcommand, tarballPath, ...rest] = args;
  const expectedFlags = ["--access", "public", "--tag", "latest"];
  if (
    subcommand !== "publish" ||
    typeof tarballPath !== "string" ||
    rest.length !== expectedFlags.length ||
    rest.some((value, index) => value !== expectedFlags[index])
  ) {
    throw new Error(`unexpected npm arguments: ${JSON.stringify(args)}`);
  }
  const bytes = readFileSync(tarballPath);
  const manifest = readPackageManifestFromTarball(tarballPath) as {
    name?: unknown;
    version?: unknown;
  };
  const name = String(manifest.name);
  const version = String(manifest.version);
  if (failOnPackage === name) {
    return { exitCode: 1, stdout: "", stderr: `simulated npm publish failure for ${name}\n` };
  }
  const shortName = name.startsWith("@changeimpact/")
    ? name.slice("@changeimpact/".length)
    : name;
  const publishUrl = `${registry.url}/@changeimpact%2f${shortName}`;
  const attachmentKey = `${name}-${version}.tgz`;
  const body = {
    _id: name,
    name,
    "dist-tags": { latest: version },
    versions: { [version]: { name, version } },
    access: "public",
    _attachments: {
      [attachmentKey]: {
        content_type: "application/octet-stream",
        data: bytes.toString("base64"),
        length: bytes.length,
      },
    },
  };
  const response = await fetchImpl(publishUrl, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer mock-local-only-token",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== 201) {
    throw new Error(`mock registry PUT failed with HTTP ${response.status}: ${text}`);
  }
  return { exitCode: 0, stdout: `+ ${name}@${version}\n`, stderr: "" };
}

interface MockSigstoreVerifier {
  verify(bundle: unknown): Promise<unknown>;
}

function createValidSigstoreVerifier(calls: unknown[] = []): MockSigstoreVerifier {
  return {
    async verify(bundle: unknown): Promise<unknown> {
      calls.push(bundle);
      return {
        identity: {
          subjectAlternativeName: EXPECTED_PROVENANCE_IDENTITY_URI,
          extensions: { issuer: EXPECTED_PROVENANCE_ISSUER },
        },
      };
    },
  };
}

function createFailingSigstoreVerifier(
  message: string,
  calls: unknown[] = [],
): MockSigstoreVerifier {
  return {
    async verify(bundle: unknown): Promise<unknown> {
      calls.push(bundle);
      throw new Error(message);
    },
  };
}

function createIdentitySigstoreVerifier(identity: {
  subjectAlternativeName: string;
  extensions?: { issuer?: string };
}): MockSigstoreVerifier {
  return {
    async verify(): Promise<unknown> {
      return { identity };
    },
  };
}

interface PipelineOptions {
  env?: Record<string, string | undefined>;
  failOnPackage?: string | null;
  verifyCliPackages?: (assetsDir: string) => Promise<void> | void;
  githubOverrides?: StubGitHubOverrides;
  sigstoreVerifier?: MockSigstoreVerifier;
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentMs = startMs;
  const sleeps: number[] = [];
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      currentMs += ms;
    },
    sleeps,
    currentMs: () => currentMs,
  };
}

function createPipelineHarness(
  fixture: ReleaseFixture,
  registry: MockRegistry,
  options: PipelineOptions = {},
) {
  const fetchImpl = createLocalhostFetch(registry);
  const calls: NpmRunnerCall[] = [];
  const state = { failOnPackage: options.failOnPackage ?? null };
  const clock = createFakeClock();
  const runner = async (
    command: string,
    args: string[],
    runnerOptions: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      shell?: boolean;
    } = {},
  ) => {
    // The production script also invokes the real verify-cli-packages.mjs via
    // process.execPath; delegate those calls to the real child-process runner.
    if (command === process.execPath) {
      return await defaultProcessRunner(command, args, runnerOptions);
    }
    calls.push({
      command,
      args: [...args],
      cwd: runnerOptions.cwd,
      shell: runnerOptions.shell,
      env: { ...(runnerOptions.env ?? {}) },
    });
    return await simulateNpmPublish({
      command,
      args,
      registry,
      fetchImpl,
      failOnPackage: state.failOnPackage,
    });
  };
  const github = createStubGitHubClient(fixture, options.githubOverrides);
  const defaultEnv = options.env ?? {};
  const defaultSigstoreVerifier = options.sigstoreVerifier ?? createValidSigstoreVerifier();

  async function run(overrides: JsonRecord = {}) {
    const tempDir = makeTempDir("changeimpact-publish-run-");
    const assetsDir = path.join(tempDir, "release-assets");
    const result = await publishExistingRelease({
      assetsDir,
      env: defaultEnv,
      processRunner: runner,
      registryUrl: registry.url,
      fetchImpl,
      expectedPackageSha256: fixture.expectedPackageSha256,
      expectedReleaseAssets: fixture.expectedReleaseAssets,
      expectedAssetIntegrity: fixture.expectedAssetIntegrity,
      runtime,
      githubClient: github.client,
      now: clock.now,
      sleep: clock.sleep,
      publishWorkflowRunUrl,
      publishSourceCommit,
      sigstoreVerifier: defaultSigstoreVerifier,
      ...(options.verifyCliPackages === undefined
        ? {}
        : { verifyCliPackages: options.verifyCliPackages }),
      ...overrides,
    });
    return { result, assetsDir };
  }

  return {
    fetchImpl,
    calls,
    state,
    github,
    run,
    clock,
    env: defaultEnv,
    sigstoreVerifier: defaultSigstoreVerifier,
  };
}

function fixtureTarballBytes(fixture: ReleaseFixture, packageName: string): Buffer {
  const bytes = fixture.tarballsByFile.get(tarballFileName(packageName));
  if (bytes === undefined) throw new Error(`fixture has no tarball for ${packageName}`);
  return bytes;
}

function seedAllPlaceholders(registry: MockRegistry): void {
  for (const name of PUBLISH_ORDER) registry.seedPlaceholder(name);
}

// ---------------------------------------------------------------------------
// Production constants
// ---------------------------------------------------------------------------

describe("publish-existing-release production identity constants", () => {
  it("pins the ten reviewed package SHA-256 hashes in CLI_CLOSURE order", () => {
    const reviewedHashes: Record<string, string> = {
      "@changeimpact/core":
        "1abcc5695736bd4c1303a69d376e1abc4006d879061a8de8531904e41de67817",
      "@changeimpact/repo-intel":
        "76df2d9c2a7d8fff89ea21f65d3c683bdfc6ae446ddb26a6280c7e06bccb7ec7",
      "@changeimpact/analyzer-ts":
        "f32a386cfc2355c9bfbebf709dd20fffa22148c5d467622f43c6bedf80c49839",
      "@changeimpact/git-intel":
        "0ca96ead1bf410d4b748933e85cb6b406be2440c290e9987696dee2311685500",
      "@changeimpact/report":
        "42fe958de7a25ff07b35a24ae01548128a9d2d0f90390955c56a957fd2f99ef8",
      "@changeimpact/engine":
        "b4dbdd2bc17663f526adf080f7534bdca3c32aa97cd373df74a147e4cec44970",
      "@changeimpact/ai":
        "c33cdadc2d7496e77a0add09cb46abccf86774b99f31df24b1e679298f6a1d48",
      "@changeimpact/server-store":
        "2c4ff0e27dad0d06ddc848646cfb6adbf5555f7bae64ddcf87157e1955ebe06c",
      "@changeimpact/postgres-store":
        "ea3d5ffb86d8d42c083822bdce65c48ce62fc88a6097027f5e097fa9a26cdfd2",
      "@changeimpact/cli":
        "54513123d998101dc3bc2dddacffe5963c82d56a750575c85e68ce5e88ac859a",
    };
    expect(EXPECTED_PACKAGE_SHA256).toEqual(reviewedHashes);
    expect(Object.keys(EXPECTED_PACKAGE_SHA256)).toEqual(PUBLISH_ORDER);
    expect(PUBLISH_ORDER).toEqual(CLI_CLOSURE.map((entry) => entry.name));
    expect(EXPECTED_RELEASE_ID).toBe(485891791);
    expect(EXPECTED_RELEASE_TAG).toBe("v1.0.0");
    expect(EXPECTED_RELEASE_COMMIT).toBe(
      "69b2e819505f5548ea9dbdade2b634e4e17137f3",
    );
    expect(EXPECTED_TAG_OBJECT_SHA).toBe(
      "49ab509f033279fd8133bb29c768a5c87affc45f",
    );
    expect(ORIGINAL_BUILD_RUN_ID).toBe("49985528305");
    expect(EXPECTED_PLACEHOLDER_VERSION).toBe("0.0.0-stage");
    expect(EXPECTED_NPM_VERSION).toBe("11.21.3");
    expect(EXPECTED_NODE_MAJOR).toBe(24);
    expect(PUBLIC_REGISTRY_URL).toBe("https://registry.npmjs.org/");
    expect(EXPECTED_RELEASE_ASSETS).toHaveLength(14);
    expect(Object.keys(EXPECTED_RELEASE_ASSET_INTEGRITY).sort()).toEqual(
      [...EXPECTED_RELEASE_ASSETS].sort(),
    );
    for (const entry of CLI_CLOSURE) {
      const integrity = EXPECTED_RELEASE_ASSET_INTEGRITY[tarballFileName(entry.name)];
      expect(integrity?.sha256, entry.name).toBe(
        EXPECTED_PACKAGE_SHA256[entry.name],
      );
    }
    expect(PROVENANCE_DISTINCTION_STATEMENT).toContain(
      "npm provenance identifies this publication workflow execution",
    );
    expect(PUBLISH_VISIBILITY_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(PUBLISH_VISIBILITY_INITIAL_DELAY_MS).toBe(15 * 1000);
    expect(PUBLISH_VISIBILITY_MAX_DELAY_MS).toBe(120 * 1000);
  });
});

// ---------------------------------------------------------------------------
// Fixture validation (real existing verify-cli-packages.mjs)
// ---------------------------------------------------------------------------

describe("synthetic v1.0.0 release fixture validation", () => {
  it("valid fixture passes full validation using the real existing verify-cli-packages.mjs", async () => {
    const fixture = buildReleaseFixture();
    expect(fixture.manifest.packages.map((item) => item.name)).toEqual(
      PUBLISH_ORDER,
    );
    expect(readdirSync(fixture.dir).sort()).toEqual(
      [...EXPECTED_RELEASE_ASSETS].sort(),
    );
    expect(readdirSync(fixture.dir)).toHaveLength(14);

    const coreTarball = fixtureTarballBytes(fixture, "@changeimpact/core");
    const coreEntries = parseTarBuffer(gunzipSync(coreTarball));
    expect(
      coreEntries.map((entry: { name: string }) => entry.name),
    ).toEqual(
      expect.arrayContaining([
        "package/package.json",
        "package/LICENSE",
        "package/dist/index.js",
        "package/dist/index.d.ts",
        "package/dist/api.js",
      ]),
    );
    const internalCore = readPackageManifestFromTarball(
      path.join(fixture.dir, "changeimpact-core-1.0.0.tgz"),
    ) as JsonRecord;
    expect(internalCore.name).toBe("@changeimpact/core");
    expect(internalCore.version).toBe("1.0.0");
    expect(internalCore.repository).toEqual({
      type: "git",
      url: EXPECTED_REPOSITORY_URL,
      directory: "packages/core",
    });

    const validation = await validateExistingReleaseAssets(fixture.dir, {
      expectedReleaseAssets: fixture.expectedReleaseAssets,
      expectedPackageSha256: fixture.expectedPackageSha256,
      env: {},
    });
    expect(validation.packages.map((pkg: { name: string }) => pkg.name)).toEqual(
      PUBLISH_ORDER,
    );
    expect(validation.checksums.size).toBe(13);
    expect(validation.manifest.version).toBe("1.0.0");
    expect(validation.manifest.schemaVersion).toBe(
      EXPECTED_MANIFEST_SCHEMA_VERSION,
    );
    const directChecksums = verifyChecksumsFile(
      fixture.dir,
      fixture.expectedReleaseAssets,
    );
    expect(directChecksums.size).toBe(13);
    expect(directChecksums.has("SHA256SUMS")).toBe(false);
  });

  it("rejects an incorrect SHA256SUMS digest", async () => {
    const fixture = buildReleaseFixture();
    const checksumPath = path.join(fixture.dir, "SHA256SUMS");
    const original = readFileSync(checksumPath, "utf8");
    const lines = original.split("\n");
    const firstLine = lines[0] ?? "";
    const match = /^([0-9a-f]{64})( {2}.+)$/u.exec(firstLine);
    if (match === null) throw new Error("fixture SHA256SUMS line was malformed");
    const wrongHash = `${match[1]?.[0] === "0" ? "1" : "0"}${match[1]?.slice(1)}`;
    lines[0] = `${wrongHash}${match[2]}`;
    writeFileSync(checksumPath, lines.join("\n"), "utf8");

    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedReleaseAssets: fixture.expectedReleaseAssets,
        expectedPackageSha256: fixture.expectedPackageSha256,
        env: {},
      }),
    ).rejects.toThrow(/checksum mismatch for /u);
    expect(() =>
      verifyChecksumsFile(fixture.dir, fixture.expectedReleaseAssets),
    ).toThrow(/checksum mismatch for /u);
  });

  it("rejects a hardcoded package SHA-256 allowlist mismatch while fixture manifest and checksums stay consistent", async () => {
    const fixture = buildReleaseFixture();
    expect(() =>
      verifyChecksumsFile(fixture.dir, fixture.expectedReleaseAssets),
    ).not.toThrow();
    const wrongAllowlist = {
      ...fixture.expectedPackageSha256,
      "@changeimpact/core": "0".repeat(64),
    };
    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedReleaseAssets: fixture.expectedReleaseAssets,
        expectedPackageSha256: wrongAllowlist,
        env: {},
        verifyCliPackages: async () => {
          throw new Error("verifier must not run after allowlist failure");
        },
      }),
    ).rejects.toThrow(
      /@changeimpact\/core: tarball SHA-256 does not match the hardcoded allowlist/u,
    );
  });

  it("rejects a tarball whose internal package name does not match its closure entry", async () => {
    const fixture = buildReleaseFixture({
      manifestOverrides: {
        "@changeimpact/repo-intel": { name: "@changeimpact/wrong-name" },
      },
    });
    expect(() =>
      verifyChecksumsFile(fixture.dir, fixture.expectedReleaseAssets),
    ).not.toThrow();
    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedReleaseAssets: fixture.expectedReleaseAssets,
        expectedPackageSha256: fixture.expectedPackageSha256,
        env: {},
        verifyCliPackages: async () => {
          throw new Error("verifier must not run after manifest failure");
        },
      }),
    ).rejects.toThrow(
      /@changeimpact\/repo-intel: internal package name is @changeimpact\/wrong-name/u,
    );
  });

  it("rejects a tarball whose internal package version is not 1.0.0", async () => {
    const fixture = buildReleaseFixture({
      manifestOverrides: {
        "@changeimpact/report": { version: "9.9.9" },
      },
    });
    expect(() =>
      verifyChecksumsFile(fixture.dir, fixture.expectedReleaseAssets),
    ).not.toThrow();
    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedReleaseAssets: fixture.expectedReleaseAssets,
        expectedPackageSha256: fixture.expectedPackageSha256,
        env: {},
        verifyCliPackages: async () => {
          throw new Error("verifier must not run after manifest failure");
        },
      }),
    ).rejects.toThrow(
      /@changeimpact\/report: internal package version is 9\.9\.9, expected 1\.0\.0/u,
    );
  });
});

// ---------------------------------------------------------------------------
// Release identity and asset inventory failures
// ---------------------------------------------------------------------------

describe("release identity verification", () => {
  it("rejects an incorrect release ID or release tag from the GitHub API", async () => {
    const fixture = buildReleaseFixture();
    const wrongId = createStubGitHubClient(fixture, {
      release: { id: EXPECTED_RELEASE_ID - 1 },
    });
    await expect(
      verifyReleaseIdentity(wrongId.client),
    ).rejects.toThrow(/release id mismatch/u);

    const wrongTag = createStubGitHubClient(fixture, {
      release: { tag_name: "v1.0.1" },
    });
    await expect(
      verifyReleaseIdentity(wrongTag.client),
    ).rejects.toThrow(/release tag mismatch/u);

    const wrongTagRef = createStubGitHubClient(fixture, {
      tagRef: { ref: "refs/tags/v1.0.1" },
    });
    await expect(
      verifyReleaseIdentity(wrongTagRef.client),
    ).rejects.toThrow(/tag ref mismatch/u);
  });

  it("rejects an incorrect source commit before downloading assets or publishing", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const wrongCommit = "b".repeat(40);
    const harness = createPipelineHarness(fixture, registry, {
      githubOverrides: {
        tagObject: { object: { sha: wrongCommit } },
      },
    });
    await expect(harness.run()).rejects.toThrow(
      /release source commit mismatch/u,
    );
    expect(harness.github.calls.getJson).toEqual([
      RELEASE_IDENTITY_API_PATHS.release,
      RELEASE_IDENTITY_API_PATHS.tagRef,
      RELEASE_IDENTITY_API_PATHS.tagObject,
    ]);
    expect(harness.github.calls.downloadAsset).toEqual([]);
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests).toHaveLength(0);
  });
});

describe("remote release asset inventory", () => {
  it("rejects a release missing an expected asset before downloading or publishing", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const missing = createStubGitHubClient(fixture, {
      assets: fixture.releaseAssets.filter((asset) => asset.name !== "SHA256SUMS"),
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(
      harness.run({ githubClient: missing.client }),
    ).rejects.toThrow(/missing release assets: SHA256SUMS/u);
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests).toHaveLength(0);
  });

  it("rejects a release with an unexpected extra asset", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const extraBytes = Buffer.from("extra", "utf8");
    const extra = createStubGitHubClient(fixture, {
      assets: [
        ...fixture.releaseAssets,
        {
          name: "unexpected-extra.txt",
          url: `https://api.github.com/repos/${EXPECTED_REPOSITORY}/releases/assets/99999`,
          size: extraBytes.length,
          digest: `sha256:${sha256Hex(extraBytes)}`,
        },
      ],
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run({ githubClient: extra.client })).rejects.toThrow(
      /unexpected release assets: unexpected-extra\.txt/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Registry preflight and full publication pipeline
// ---------------------------------------------------------------------------

describe("registry planning and trusted publication pipeline", () => {
  it("plans all ten publish actions in PUBLISH_ORDER when only 0.0.0-stage placeholders exist", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const fetchImpl = createLocalhostFetch(registry);
    const validation = await validateExistingReleaseAssets(fixture.dir, {
      expectedReleaseAssets: fixture.expectedReleaseAssets,
      expectedPackageSha256: fixture.expectedPackageSha256,
      env: {},
      verifyCliPackages: async () => {},
    });
    const plan = await planRegistryPublications({
      packages: validation.packages,
      registryUrl: registry.url,
      fetchImpl,
    });
    expect(plan).toHaveLength(10);
    expect(plan.map((item: { name: string }) => item.name)).toEqual(PUBLISH_ORDER);
    expect(plan.every((item: { action: string }) => item.action === "publish")).toBe(true);
    for (const item of plan) {
      const bytes = fixtureTarballBytes(fixture, item.name);
      expect(item.bytes).toBe(bytes.length);
      expect(item.sha256).toBe(sha256Hex(bytes));
      expect(item.integrity).toBe(sha512Sri(bytes));
      expect(item.shasum).toBe(sha1Hex(bytes));
      expect(item.attestationUrl).toBeNull();
    }
    expect(registry.uploads).toHaveLength(0);
    expect(fetchImpl.origins()).toEqual([registry.origin]);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("skips all ten packages with zero uploads when matching 1.0.0 versions and latest tags exist", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    for (const name of PUBLISH_ORDER) {
      registry.seedPlaceholder(name);
      registry.seedRelease(name, fixtureTarballBytes(fixture, name), {
        latest: RELEASE_VERSION,
      });
    }
    const verifiedBundles: unknown[] = [];
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createValidSigstoreVerifier(verifiedBundles),
    });
    const { result } = await harness.run();
    expect(result.plan.every((item: { action: string }) => item.action === "skip")).toBe(true);
    expect(result.results.every((item: { status: string }) => item.status === "skipped")).toBe(true);
    expect(result.results.map((item: { name: string }) => item.name)).toEqual(PUBLISH_ORDER);
    expect(verifiedBundles).toHaveLength(10);
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
    expect(harness.fetchImpl.origins()).toEqual([registry.origin]);
  });

  it("accepts the real registry v0.3 Sigstore bundle mediaType after cryptographic verification", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const cliBytes = fixtureTarballBytes(fixture, "@changeimpact/cli");
    const record = registry.seedRelease("@changeimpact/cli", cliBytes, {
      latest: RELEASE_VERSION,
    });
    const endpoint = buildProvenanceAttestationResponse(
      "@changeimpact/cli",
      RELEASE_VERSION,
      cliBytes,
    );
    const attestations = endpoint["attestations"];
    if (!Array.isArray(attestations)) throw new Error("fixture endpoint lost attestations");
    const slsaEntry = attestations.find(
      (entry) => isRecord(entry) && entry["predicateType"] === "https://slsa.dev/provenance/v1",
    );
    if (!isRecord(slsaEntry) || !isRecord(slsaEntry["bundle"])) {
      throw new Error("fixture endpoint lost SLSA bundle");
    }
    slsaEntry["bundle"]["mediaType"] = "application/vnd.dev.sigstore.bundle.v0.3+json";
    registry.setAttestationEndpoint(record.attestationUrl, { status: 200, body: endpoint });
    const fetchImpl = createLocalhostFetch(registry);
    const verified = await verifyNpmProvenance({
      packageName: "@changeimpact/cli",
      version: RELEASE_VERSION,
      expectedSha512: sha512Hex(cliBytes),
      attestationUrl: record.attestationUrl,
      registryUrl: registry.url,
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(),
    });
    expect(verified.attestations[0]?.subjectName).toBe(
      "pkg:npm/%40changeimpact/cli@1.0.0",
    );
    expect(verified.attestations[0]?.certificateIdentity).toBe(
      EXPECTED_PROVENANCE_IDENTITY_URI,
    );
    expect(verified.attestations[0]?.certificateIssuer).toBe(EXPECTED_PROVENANCE_ISSUER);
  });

  it("existing matching package without npm provenance metadata aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
      includeAttestations: false,
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /existing 1\.0\.0 is missing dist\.attestations; cannot skip without npm provenance/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with malformed npm provenance endpoint aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const record = registry.seedRelease(
      "@changeimpact/cli",
      fixtureTarballBytes(fixture, "@changeimpact/cli"),
      { latest: RELEASE_VERSION },
    );
    registry.setAttestationEndpoint(record.attestationUrl, {
      status: 200,
      body: {
        attestations: [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: {
              mediaType: "application/vnd.dev.sigstore.bundle+json;version=0.2",
              verificationMaterial: {},
              dsseEnvelope: {
                payloadType: "application/vnd.in-toto+json",
                payload: Buffer.from("not JSON", "utf8").toString("base64"),
                signatures: [{ sig: "bW9jay1zaWduYXR1cmU=", keyid: "" }],
              },
            },
          },
        ],
      },
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA attestation DSSE payload is not valid base64 JSON/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with SLSA provenance for a different digest aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const record = registry.seedRelease(
      "@changeimpact/cli",
      fixtureTarballBytes(fixture, "@changeimpact/cli"),
      { latest: RELEASE_VERSION },
    );
    registry.setAttestationEndpoint(record.attestationUrl, {
      status: 200,
      body: buildProvenanceAttestationResponse(
        "@changeimpact/cli",
        RELEASE_VERSION,
        Buffer.from("different tarball bytes", "utf8"),
      ),
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA provenance subject SHA-512 digest does not match the expected package artifact digest/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with SLSA provenance naming a different package aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const record = registry.seedRelease(
      "@changeimpact/cli",
      fixtureTarballBytes(fixture, "@changeimpact/cli"),
      { latest: RELEASE_VERSION },
    );
    registry.setAttestationEndpoint(record.attestationUrl, {
      status: 200,
      body: buildProvenanceAttestationResponse(
        "@changeimpact/core",
        RELEASE_VERSION,
        fixtureTarballBytes(fixture, "@changeimpact/cli"),
      ),
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA provenance subject package mismatch/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("aborts preflight with zero publishes when the last package has mismatched 1.0.0 integrity", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /@changeimpact\/cli: existing dist\.integrity does not match the original tarball SHA-512 SRI/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    for (const name of PUBLISH_ORDER.slice(0, -1)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeUndefined();
    }
    const packumentRequests = registry.requests
      .filter((request) => request.method === "GET")
      .map((request) => decodeURIComponent(new URL(request.url).pathname))
      .filter((pathname) => pathname.startsWith("/@changeimpact/"));
    expect([...new Set(packumentRequests)]).toEqual(
      PUBLISH_ORDER.map((name) => `/${name}`),
    );
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("aborts with zero uploads when an unexpected newer version 2.0.0 is published", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRawVersion(
      "@changeimpact/report",
      "2.0.0",
      {
        name: "@changeimpact/report",
        version: "2.0.0",
        dist: {
          tarball: `${registry.origin}/tarballs/future.tgz`,
          integrity: "sha512-future",
          shasum: "future",
        },
      },
      "2.0.0",
    );
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /@changeimpact\/report: unexpected published version\(s\) on public registry: 2\.0\.0/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    for (const name of PUBLISH_ORDER.slice(0, 4)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeUndefined();
    }
  });

  it("aborts with zero uploads on a conflicting latest dist-tag and never repairs dist-tags", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    for (const name of PUBLISH_ORDER) {
      registry.seedRelease(name, fixtureTarballBytes(fixture, name), {
        latest:
          name === "@changeimpact/engine"
            ? EXPECTED_PLACEHOLDER_VERSION
            : RELEASE_VERSION,
      });
    }
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /@changeimpact\/engine: existing 1\.0\.0 requires latest dist-tag 1\.0\.0, found 0\.0\.0-stage; dist-tags are never repaired/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.packages.get("@changeimpact/engine")?.["dist-tags"].latest).toBe(
      EXPECTED_PLACEHOLDER_VERSION,
    );
  });

  it("existing matching package with invalid DSSE signature aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createFailingSigstoreVerifier(
        "SIGNATURE_ERROR: signature verification failed",
      ),
    });
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA provenance cryptographic verification failed: SIGNATURE_ERROR: signature verification failed/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with untrusted signing certificate aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createFailingSigstoreVerifier(
        "CERTIFICATE_ERROR: no trusted certificate path found",
      ),
    });
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA provenance cryptographic verification failed: CERTIFICATE_ERROR: no trusted certificate path found/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with missing or invalid transparency-log proof aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createFailingSigstoreVerifier(
        "TLOG_ERROR: expected 1 tlog entries, got 0",
      ),
    });
    await expect(harness.run()).rejects.toThrow(
      /npm SLSA provenance cryptographic verification failed: TLOG_ERROR: expected 1 tlog entries, got 0/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with wrong certificate issuer aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createIdentitySigstoreVerifier({
        subjectAlternativeName: EXPECTED_PROVENANCE_IDENTITY_URI,
        extensions: { issuer: "https://accounts.google.com" },
      }),
    });
    await expect(harness.run()).rejects.toThrow(
      /Sigstore certificate issuer mismatch: expected https:\/\/token\.actions\.githubusercontent\.com/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("existing matching package with wrong GitHub identity aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease("@changeimpact/cli", fixtureTarballBytes(fixture, "@changeimpact/cli"), {
      latest: RELEASE_VERSION,
    });
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createIdentitySigstoreVerifier({
        subjectAlternativeName:
          "https://github.com/Aliahasan399/Other/.github/workflows/release.yml@refs/heads/main",
        extensions: { issuer: EXPECTED_PROVENANCE_ISSUER },
      }),
    });
    await expect(harness.run()).rejects.toThrow(
      /Sigstore certificate identity mismatch/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("correct provenance but wrong registry tarball bytes aborts with zero publishes", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const expectedBytes = fixtureTarballBytes(fixture, "@changeimpact/cli");
    const tamperedBytes = Buffer.from("tampered registry tarball bytes", "utf8");
    const record = registry.seedRelease("@changeimpact/cli", tamperedBytes, {
      integrity: sha512Sri(expectedBytes),
      shasum: sha1Hex(expectedBytes),
      latest: RELEASE_VERSION,
    });
    registry.setAttestationEndpoint(record.attestationUrl, {
      status: 200,
      body: buildProvenanceAttestationResponse(
        "@changeimpact/cli",
        RELEASE_VERSION,
        expectedBytes,
      ),
    });
    const harness = createPipelineHarness(fixture, registry);
    await expect(harness.run()).rejects.toThrow(
      /@changeimpact\/cli: registry tarball size mismatch|@changeimpact\/cli: registry tarball SHA-256 mismatch/u,
    );
    expect(harness.calls).toEqual([]);
    expect(registry.uploads).toHaveLength(0);
    expect(registry.requests.some((request) => request.method === "PUT")).toBe(false);
  });

  it("invalid attestation during post-publication verification aborts all remaining publications", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createFailingSigstoreVerifier(
        "SIGNATURE_ERROR: simulated signature verification failure",
      ),
    });
    await expect(harness.run()).rejects.toThrow(
      /@changeimpact\/core: npm SLSA provenance cryptographic verification failed: SIGNATURE_ERROR: simulated signature verification failure/u,
    );
    expect(harness.calls).toHaveLength(1);
    expect(registry.uploads.map((upload) => upload.name)).toEqual(["@changeimpact/core"]);
    for (const name of PUBLISH_ORDER.slice(1)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeUndefined();
    }
  });

  it("publishes core first, verifies provenance, and records its attestation URL", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry);
    const { result } = await harness.run();
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER);
    expect(registry.uploads[0]?.name).toBe("@changeimpact/core");
    expect(registry.uploads[0]?.bytes.equals(fixtureTarballBytes(fixture, "@changeimpact/core"))).toBe(true);
    expect(result.results[0]).toMatchObject({
      name: "@changeimpact/core",
      status: "published",
      verified: true,
      provenancePredicate: "https://slsa.dev/provenance/v1",
    });
    expect(result.results[0].attestationUrl).toMatch(
      new RegExp(`^${registry.origin.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/-/npm/v1/attestations/`, "u"),
    );
    expect(result.results[0].attestationUrl).toBe(
      `${registry.origin}/-/npm/v1/attestations/${encodeURIComponent("@changeimpact/core")}@1.0.0`,
    );
    expect(result.results.every((item: { status: string }) => item.status === "published")).toBe(true);
    expect(result.summary).toContain(PROVENANCE_DISTINCTION_STATEMENT);
    expect(result.summary).toContain(result.results[0].attestationUrl);
  });

  it("leaves earlier packages published when a mid-sequence npm publish fails", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry, {
      failOnPackage: "@changeimpact/report",
    });
    await expect(harness.run()).rejects.toThrow(
      /npm publish failed for @changeimpact\/report \(exit 1\)/u,
    );
    expect(harness.calls).toHaveLength(5);
    expect(registry.uploads.map((upload) => upload.name)).toEqual([
      "@changeimpact/core",
      "@changeimpact/repo-intel",
      "@changeimpact/analyzer-ts",
      "@changeimpact/git-intel",
    ]);
    for (const name of ["@changeimpact/core", "@changeimpact/repo-intel", "@changeimpact/analyzer-ts", "@changeimpact/git-intel"]) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeDefined();
    }
    expect(registry.packages.get("@changeimpact/report")?.versions[RELEASE_VERSION]).toBeUndefined();
    for (const name of PUBLISH_ORDER.slice(5)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeUndefined();
    }
  });

  it("partial recovery rerun skips previous packages with valid attestations, publishes remaining, then final rerun uploads nothing", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry, {
      failOnPackage: "@changeimpact/report",
    });
    await expect(harness.run()).rejects.toThrow(
      /npm publish failed for @changeimpact\/report \(exit 1\)/u,
    );
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER.slice(0, 4));
    expect(harness.calls).toHaveLength(5);

    harness.state.failOnPackage = null;
    const second = await harness.run();
    expect(second.result.plan.map((item: { action: string }) => item.action)).toEqual([
      "skip",
      "skip",
      "skip",
      "skip",
      "publish",
      "publish",
      "publish",
      "publish",
      "publish",
      "publish",
    ]);
    expect(second.result.results.slice(0, 4).every((item: { status: string }) => item.status === "skipped")).toBe(true);
    for (const skippedPlan of second.result.plan.slice(0, 4)) {
      expect(skippedPlan.provenancePredicate).toBe("https://slsa.dev/provenance/v1");
      expect(skippedPlan.attestationUrl).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/-\/npm\/v1\/attestations\//u,
      );
    }
    expect(second.result.results.slice(4).every((item: { status: string }) => item.status === "published")).toBe(true);
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER);
    expect(harness.calls).toHaveLength(11);
    const callsAfterSecondRun = harness.calls.length;

    const third = await harness.run();
    expect(third.result.results.every((item: { status: string }) => item.status === "skipped")).toBe(true);
    expect(registry.uploads).toHaveLength(10);
    expect(harness.calls).toHaveLength(callsAfterSecondRun);
    for (const name of PUBLISH_ORDER) {
      expect(registry.packages.get(name)?.["dist-tags"].latest, name).toBe(RELEASE_VERSION);
    }
  });

  it("succeeds with env {} and requires no OIDC environment variables", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry, { env: {} });
    const { result } = await harness.run();
    expect(result.results.every((item: { status: string }) => item.status === "published")).toBe(true);
    expect(result.runtime).toEqual({
      nodeVersion: "24.24.0",
      nodeMajor: 24,
      npmVersion: "11.21.3",
    });
    expect(harness.calls).toHaveLength(10);
    for (const call of harness.calls) {
      expect(call.env).toEqual({});
      expect(call.env).not.toHaveProperty("ACTIONS_ID_TOKEN_REQUEST_URL");
      expect(call.env).not.toHaveProperty("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
      expect(call.env).not.toHaveProperty("NODE_AUTH_TOKEN");
      expect(call.env).not.toHaveProperty("NPM_TOKEN");
      expect(call.env).not.toHaveProperty("GH_TOKEN");
      expect(call.env).not.toHaveProperty("GITHUB_TOKEN");
    }
  });

  it("uses a localhost-only fetch wrapper for every pipeline request with no real registry contact", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const harness = createPipelineHarness(fixture, registry);
    await harness.run();
    expect(harness.fetchImpl.recordedUrls.length).toBeGreaterThan(0);
    expect(harness.fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(harness.fetchImpl.origins()).toEqual([registry.origin]);
    expect(registry.requests.length).toBeGreaterThan(0);
    expect(
      registry.requests.every((request) => request.hostname === "127.0.0.1"),
    ).toBe(true);
    expect(
      harness.fetchImpl.recordedUrls.some((url) => url.includes("registry.npmjs.org")),
    ).toBe(false);
    const blocked = createLocalhostFetch(registry);
    await expect(
      blocked(`${PUBLIC_REGISTRY_URL}@changeimpact%2fcore`),
    ).rejects.toThrow(/refusing non-localhost request in test/u);
  });

  it("invokes npm publish with exact args, assetsDir cwd, shell false, and sanitized env", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const parentEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH ?? "",
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
      PUBLISH_WORKFLOW_RUN_URL: publishWorkflowRunUrl,
      PUBLISH_SOURCE_COMMIT: publishSourceCommit,
      GH_TOKEN: "github-parent-only",
      GITHUB_TOKEN: "github-parent-only-2",
      REQUESTED_RELEASE_TAG: "v1.0.0",
      CONFIRM_RELEASE: "v1.0.0",
    };
    const harness = createPipelineHarness(fixture, registry, { env: parentEnv });
    const { result, assetsDir } = await harness.run();
    expect(result.results).toHaveLength(10);
    expect(harness.calls).toHaveLength(10);
    for (const [index, call] of harness.calls.entries()) {
      const packageName = PUBLISH_ORDER[index];
      expect(packageName).toBeDefined();
      expect(call.command).toBe("npm");
      expect(call.args).toEqual([
        "publish",
        path.join(assetsDir, tarballFileName(packageName)),
        "--access",
        "public",
        "--tag",
        "latest",
      ]);
      expect(call.cwd).toBe(assetsDir);
      expect(call.shell).toBe(false);
      expect(call.env.NPM_TRUSTED_PUBLISHING_ENABLED).toBe("true");
      expect(call.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe("https://example.invalid/oidc");
      expect(call.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe("oidc-request-token");
      expect(call.env.PUBLISH_WORKFLOW_RUN_URL).toBe(publishWorkflowRunUrl);
      expect(call.env.PUBLISH_SOURCE_COMMIT).toBe(publishSourceCommit);
      expect(call.env).not.toHaveProperty("GH_TOKEN");
      expect(call.env).not.toHaveProperty("GITHUB_TOKEN");
      expect(call.env).not.toHaveProperty("NODE_AUTH_TOKEN");
      expect(call.env).not.toHaveProperty("NPM_TOKEN");
    }

    await expect(
      publishExistingRelease({
        assetsDir: path.join(makeTempDir(), "never-created"),
        env: { NPM_TOKEN: "forbidden" },
      }),
    ).rejects.toThrow(/forbidden environment variable must not be present: NPM_TOKEN/u);
    await expect(
      publishExistingRelease({
        assetsDir: path.join(makeTempDir(), "never-created"),
        env: { NODE_AUTH_TOKEN: "forbidden" },
      }),
    ).rejects.toThrow(
      /forbidden environment variable must not be present: NODE_AUTH_TOKEN/u,
    );
  });
});

// ---------------------------------------------------------------------------
// Registry visibility polling and recovery for delayed npm publication
// ---------------------------------------------------------------------------

const CORE_PACKAGE = "@changeimpact/core";

interface DirectVerifyOverrides {
  sigstoreVerifier?: MockSigstoreVerifier;
  timeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  fetchImpl?: LocalhostFetch;
}

function registryGetPaths(registry: MockRegistry): string[] {
  return registry.requests
    .filter((request) => request.method === "GET")
    .map((request) => decodeURIComponent(new URL(request.url).pathname));
}

function placeholderPackumentBody(
  registry: MockRegistry,
  name = CORE_PACKAGE,
): JsonRecord {
  return {
    name,
    "dist-tags": { latest: EXPECTED_PLACEHOLDER_VERSION },
    versions: {
      [EXPECTED_PLACEHOLDER_VERSION]: {
        name,
        version: EXPECTED_PLACEHOLDER_VERSION,
        dist: {
          tarball: `${registry.origin}/tarballs/${encodeURIComponent(name)}/${EXPECTED_PLACEHOLDER_VERSION}.tgz`,
        },
      },
    },
  };
}

function createDirectCoreVerification(
  fixture: ReleaseFixture,
  registry: MockRegistry,
  clock: ReturnType<typeof createFakeClock>,
  overrides: DirectVerifyOverrides = {},
) {
  const bytes = fixtureTarballBytes(fixture, CORE_PACKAGE);
  const fetchImpl = overrides.fetchImpl ?? createLocalhostFetch(registry);
  return {
    bytes,
    fetchImpl,
    options: {
      packageName: CORE_PACKAGE,
      expectedBytes: bytes.length,
      expectedSha256: sha256Hex(bytes),
      expectedIntegrity: sha512Sri(bytes),
      expectedShasum: sha1Hex(bytes),
      expectedSha512: sha512Hex(bytes),
      registryUrl: registry.url,
      fetchImpl,
      sigstoreVerifier: overrides.sigstoreVerifier ?? createValidSigstoreVerifier(),
      timeoutMs: overrides.timeoutMs ?? 60_000,
      initialDelayMs: overrides.initialDelayMs ?? 15_000,
      maxDelayMs: overrides.maxDelayMs ?? 30_000,
      now: clock.now,
      sleep: clock.sleep,
    },
  };
}

interface InstrumentedFetchOptions {
  hang?: (parsedUrl: URL) => boolean;
  ignoreAbort?: boolean;
  stallBody?: (parsedUrl: URL) => boolean;
  failOnce?: (parsedUrl: URL, seenCountForPath: number) => string | null | undefined;
  onRequest?: (parsedUrl: URL) => void;
}

interface InstrumentedLocalhostFetch extends LocalhostFetch {
  seenSignals: AbortSignal[];
  abortedSignals: AbortSignal[];
}

function createInstrumentedLocalhostFetch(
  registry: MockRegistry,
  options: InstrumentedFetchOptions = {},
): InstrumentedLocalhostFetch {
  const base = createLocalhostFetch(registry);
  const recordedUrls: string[] = [];
  const seenSignals: AbortSignal[] = [];
  const abortedSignals: AbortSignal[] = [];
  const pathCounts = new Map<string, number>();
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    recordedUrls.push(parsed.toString());
    if (parsed.hostname !== "127.0.0.1" || parsed.origin !== registry.origin) {
      throw new Error(`refusing non-localhost request in test: ${parsed.toString()}`);
    }
    const pathKey = decodeURIComponent(parsed.pathname);
    const seenCount = (pathCounts.get(pathKey) ?? 0) + 1;
    pathCounts.set(pathKey, seenCount);
    options.onRequest?.(parsed);
    const signal = init?.signal;
    if (signal === undefined || signal === null || !(signal instanceof AbortSignal)) {
      throw new Error(
        `registry request is missing an AbortSignal: ${parsed.toString()}`,
      );
    }
    seenSignals.push(signal);
    signal.addEventListener(
      "abort",
      () => {
        abortedSignals.push(signal);
      },
      { once: true },
    );
    const failure = options.failOnce?.(parsed, seenCount);
    if (typeof failure === "string") {
      throw new TypeError(failure);
    }
    if (options.hang?.(parsed) === true) {
      if (options.ignoreAbort === true) {
        return await new Promise<Response>(() => {});
      }
      return await new Promise<Response>((_, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (options.stallBody?.(parsed) === true) {
      return {
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: () => new Promise<string>(() => {}),
        json: () => new Promise<unknown>(() => {}),
        arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
      } as unknown as Response;
    }
    return await base(parsed.toString(), init);
  };
  return Object.assign(fetchImpl, {
    recordedUrls,
    seenSignals,
    abortedSignals,
    origins: () => [...new Set(recordedUrls.map((url) => new URL(url).origin))],
    hostnames: () => [...new Set(recordedUrls.map((url) => new URL(url).hostname))],
  });
}

describe("registry visibility polling after npm publish", () => {
  it("verifies immediately without sleeping when metadata and tarball are already visible", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    const bytes = fixtureTarballBytes(fixture, CORE_PACKAGE);
    const record = registry.seedRelease(CORE_PACKAGE, bytes, {
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options, fetchImpl } = createDirectCoreVerification(
      fixture,
      registry,
      clock,
      { sigstoreVerifier: createValidSigstoreVerifier(verifierCalls) },
    );

    const result = await verifyPublishedPackage(options);
    expect(result).toMatchObject({
      name: CORE_PACKAGE,
      version: RELEASE_VERSION,
      integrity: sha512Sri(bytes),
      shasum: sha1Hex(bytes),
      attestationUrl: record.attestationUrl,
      provenancePredicate: "https://slsa.dev/provenance/v1",
      provenanceIdentity: EXPECTED_PROVENANCE_IDENTITY_URI,
      provenanceIssuer: EXPECTED_PROVENANCE_ISSUER,
    });
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(1);
    expect(
      registryGetPaths(registry).filter((pathname) => pathname === "/@changeimpact/core"),
    ).toHaveLength(1);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(fetchImpl.origins()).toEqual([registry.origin]);
  });

  it("retries an HTTP 404 packument response and succeeds once metadata becomes visible", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 404,
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(result.version).toBe(RELEASE_VERSION);
    expect(clock.sleeps).toEqual([15_000]);
    expect(
      registryGetPaths(registry).filter((pathname) => pathname === "/@changeimpact/core"),
    ).toHaveLength(2);
    expect(verifierCalls).toHaveLength(1);
  });

  it("polls while 1.0.0 is absent from an already-visible packument then verifies the visible version", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 200,
      body: placeholderPackumentBody(registry),
      times: 2,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000, 30_000]);
    expect(
      registryGetPaths(registry).filter((pathname) => pathname === "/@changeimpact/core"),
    ).toHaveLength(3);
    expect(verifierCalls).toHaveLength(1);
  });

  it("waits for tarball endpoint availability after metadata is already visible", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "tarball",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 404,
      times: 2,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000, 30_000]);
    const paths = registryGetPaths(registry);
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(3);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(3);
    expect(verifierCalls).toHaveLength(1);
  });

  it("honors Retry-After seconds on HTTP 429 and succeeds after the requested delay", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 429,
      headers: { "retry-after": "40" },
      body: { error: "rate limited" },
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
      timeoutMs: 120_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([40_000]);
    expect(verifierCalls).toHaveLength(1);
  });

  it("honors an HTTP-date Retry-After header on transient 503 using the injected clock", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock(1_700_000_000_000);
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 503,
      headers: {
        "retry-after": new Date(1_700_000_055_000).toUTCString(),
      },
      times: 1,
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      timeoutMs: 120_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([55_000]);
  });

  it("retries transient 5xx responses for metadata and tarball without publishing anything", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 503,
      times: 1,
    });
    registry.addFault({
      kind: "tarball",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 502,
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000, 30_000]);
    const paths = registryGetPaths(registry);
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(3);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(2);
    expect(verifierCalls).toHaveLength(1);
  });

  it("fails closed immediately on mismatched visible metadata without retrying", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      integrity:
        "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /@changeimpact\/core: published dist\.integrity mismatch/u,
    );
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(0);
    const paths = registryGetPaths(registry);
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(0);
  });

  it("fails closed immediately on a wrong registry tarball digest after visibility", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    const bytes = fixtureTarballBytes(fixture, CORE_PACKAGE);
    const tampered = Buffer.from(bytes);
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    registry.seedRelease(CORE_PACKAGE, tampered, {
      integrity: sha512Sri(bytes),
      shasum: sha1Hex(bytes),
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /@changeimpact\/core: registry tarball SHA-256 mismatch/u,
    );
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(0);
    const paths = registryGetPaths(registry);
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(1);
  });

  it("fails closed immediately on invalid cryptographic provenance after visibility", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createFailingSigstoreVerifier(
        "SIGNATURE_ERROR: simulated signature verification failure",
        verifierCalls,
      ),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /@changeimpact\/core: npm SLSA provenance cryptographic verification failed: SIGNATURE_ERROR: simulated signature verification failure/u,
    );
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(1);
    const paths = registryGetPaths(registry);
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(1);
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(1);
  });

  it("enforces the expected signer identity after visibility without retrying", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    const clock = createFakeClock();
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createIdentitySigstoreVerifier({
        subjectAlternativeName:
          "https://github.com/Aliahasan399/Other/.github/workflows/release.yml@refs/heads/main",
        extensions: { issuer: EXPECTED_PROVENANCE_ISSUER },
      }),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /Sigstore certificate identity mismatch/u,
    );
    expect(clock.sleeps).toEqual([]);
  });

  it("times out with a clear accepted-publication error and bounded sleeps when visibility never arrives", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 404,
      times: Number.POSITIVE_INFINITY,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
      timeoutMs: 60_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    let caught: unknown;
    try {
      await verifyPublishedPackage(options);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "@changeimpact/core@1.0.0: npm accepted publication but availability could not be verified within 60000 ms (3 attempts",
    );
    expect(message).toContain("under npm malware scanning");
    expect(message).toContain("no second publish was attempted");
    expect(message).toContain("preflight cryptographically verifies and skips it");
    expect(clock.sleeps).toEqual([15_000, 30_000, 15_000]);
    expect(clock.currentMs()).toBe(1_700_000_060_000);
    expect(verifierCalls).toHaveLength(0);
    expect(
      registryGetPaths(registry).filter((pathname) => pathname === "/@changeimpact/core"),
    ).toHaveLength(3);
  });

  it("keeps every visibility retry on the configured localhost registry origin", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 404,
      times: 1,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 503,
      times: 1,
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 429,
      headers: { "retry-after": "1" },
      times: 1,
    });
    const clock = createFakeClock();
    const { options, fetchImpl } = createDirectCoreVerification(
      fixture,
      registry,
      clock,
      {
        timeoutMs: 120_000,
        initialDelayMs: 15_000,
        maxDelayMs: 30_000,
      },
    );

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000, 30_000, 30_000]);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(fetchImpl.origins()).toEqual([registry.origin]);
    expect(
      fetchImpl.recordedUrls.every((url) => url.startsWith(registry.origin)),
    ).toBe(true);
    expect(
      fetchImpl.recordedUrls.some((url) => url.includes("registry.npmjs.org")),
    ).toBe(false);
    expect(registry.requests.every((request) => request.hostname === "127.0.0.1")).toBe(
      true,
    );
  });
});

describe("strict visibility deadline abort and provenance availability", () => {
  async function seedDirectCoreRelease(fixture: ReleaseFixture): Promise<MockRegistry> {
    const registry = await startMockRegistry();
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    return registry;
  }

  it("passes a deadline-bounded AbortSignal to packument, tarball, and attestation requests", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(fetchImpl.seenSignals).toHaveLength(3);
    expect(
      fetchImpl.seenSignals.every((signal) => signal instanceof AbortSignal),
    ).toBe(true);
    expect(fetchImpl.seenSignals.every((signal) => !signal.aborted)).toBe(true);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(1);
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(1);
    expect(verifierCalls).toHaveLength(1);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(fetchImpl.origins()).toEqual([registry.origin]);
  });

  it("aborts a hung packument request at the wall-clock deadline without retrying", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      hang: (parsed) => decodeURIComponent(parsed.pathname) === "/@changeimpact/core",
      ignoreAbort: true,
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 150,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await verifyPublishedPackage(options);
    } catch (error) {
      caught = error;
    }
    const elapsed = Date.now() - startedAt;
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "@changeimpact/core@1.0.0: npm accepted publication but availability could not be verified within 150 ms",
    );
    expect(message).toContain(
      "last observation: @changeimpact/core: public registry packument: request timed out at deadline",
    );
    expect(fetchImpl.seenSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals[0]?.aborted).toBe(true);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(0);
    expect(clock.sleeps).toEqual([]);
    expect(elapsed).toBeLessThan(5_000);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("aborts a hung tarball request at the wall-clock deadline without retrying", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      hang: (parsed) => decodedPathIncludes(parsed, "/tarballs/"),
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 150,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    let caught: unknown;
    try {
      await verifyPublishedPackage(options);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "@changeimpact/core@1.0.0: npm accepted publication but availability could not be verified within 150 ms",
    );
    expect(message).toContain(
      "last observation: registry tarball: request timed out at deadline",
    );
    expect(fetchImpl.seenSignals).toHaveLength(2);
    expect(fetchImpl.abortedSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals[0]?.aborted).toBe(true);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("aborts a stalled response body at the wall-clock deadline", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      stallBody: (parsed) => decodeURIComponent(parsed.pathname) === "/@changeimpact/core",
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 150,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /npm accepted publication but availability could not be verified within 150 ms/u,
    );
    expect(fetchImpl.seenSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals[0]?.aborted).toBe(true);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(paths.filter((pathname) => pathname === "/@changeimpact/core")).toHaveLength(1);
    expect(paths.filter((pathname) => pathname.includes("/tarballs/"))).toHaveLength(0);
    expect(clock.sleeps).toEqual([]);
  });

  it("aborts a hung attestation request at the wall-clock deadline without retrying", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      hang: (parsed) => decodedPathIncludes(parsed, "/-/npm/v1/attestations/"),
    });
    const verifierCalls: unknown[] = [];
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 150,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    let caught: unknown;
    try {
      await verifyPublishedPackage(options);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "npm accepted publication but availability could not be verified within 150 ms",
    );
    expect(message).toContain(
      "last observation: @changeimpact/core: npm attestation endpoint: request timed out at deadline",
    );
    expect(fetchImpl.seenSignals).toHaveLength(3);
    expect(fetchImpl.abortedSignals).toHaveLength(1);
    expect(fetchImpl.abortedSignals[0]?.aborted).toBe(true);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(1);
    expect(verifierCalls).toHaveLength(0);
    expect(clock.sleeps).toEqual([]);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("starts no further registry request once backoff reaches the deadline", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 404,
      times: Number.POSITIVE_INFINITY,
    });
    const clock = createFakeClock();
    const requestTimes: number[] = [];
    const requestPaths: string[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      onRequest: (parsed) => {
        requestTimes.push(clock.currentMs());
        requestPaths.push(decodeURIComponent(parsed.pathname));
      },
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 60_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
      sigstoreVerifier: createValidSigstoreVerifier(),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /npm accepted publication but availability could not be verified within 60000 ms \(3 attempts/u,
    );
    const deadline = 1_700_000_000_000 + 60_000;
    expect(requestPaths).toEqual([
      "/@changeimpact/core",
      "/@changeimpact/core",
      "/@changeimpact/core",
    ]);
    expect(requestTimes).toEqual([
      1_700_000_000_000,
      1_700_000_015_000,
      1_700_000_045_000,
    ]);
    expect(requestTimes.every((timestamp) => timestamp < deadline)).toBe(true);
    expect(clock.currentMs()).toBe(deadline);
    expect(clock.sleeps).toEqual([15_000, 30_000, 15_000]);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("retries attestation endpoint 404 and succeeds after provenance verification", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 404,
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000]);
    expect(verifierCalls).toHaveLength(1);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(2);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("retries attestation endpoint 503 and succeeds after provenance verification", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 503,
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000]);
    expect(verifierCalls).toHaveLength(1);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(2);
  });

  it("honors Retry-After on attestation endpoint 429 before verifying provenance", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 429,
      headers: { "retry-after": "40" },
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 120_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([40_000]);
    expect(verifierCalls).toHaveLength(1);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(2);
  });

  it("retries a transient attestation network failure before verifying provenance", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      failOnce: (parsed, seen) =>
        seen === 1 && decodedPathIncludes(parsed, "/-/npm/v1/attestations/")
          ? "simulated socket reset"
          : null,
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    const result = await verifyPublishedPackage(options);
    expect(result.name).toBe(CORE_PACKAGE);
    expect(clock.sleeps).toEqual([15_000]);
    expect(verifierCalls).toHaveLength(1);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(2);
  });

  it("fails at the deadline when the attestation endpoint remains unavailable", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 503,
      times: Number.POSITIVE_INFINITY,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const attestationRequestTimes: number[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry, {
      onRequest: (parsed) => {
        if (decodedPathIncludes(parsed, "/-/npm/v1/attestations/")) {
          attestationRequestTimes.push(clock.currentMs());
        }
      },
    });
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      timeoutMs: 60_000,
      initialDelayMs: 15_000,
      maxDelayMs: 30_000,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    let caught: unknown;
    try {
      await verifyPublishedPackage(options);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "@changeimpact/core@1.0.0: npm accepted publication but availability could not be verified within 60000 ms",
    );
    expect(message).toContain(
      "last observation: @changeimpact/core: npm attestation endpoint returned transient HTTP 503",
    );
    expect(attestationRequestTimes).toEqual([
      1_700_000_000_000,
      1_700_000_015_000,
      1_700_000_045_000,
    ]);
    expect(
      attestationRequestTimes.every(
        (timestamp) => timestamp < 1_700_000_060_000,
      ),
    ).toBe(true);
    expect(clock.sleeps).toEqual([15_000, 30_000, 15_000]);
    expect(clock.currentMs()).toBe(1_700_000_060_000);
    expect(verifierCalls).toHaveLength(0);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("fails immediately without retry on invalid attestation endpoint JSON", async () => {
    const fixture = buildReleaseFixture();
    const registry = await seedDirectCoreRelease(fixture);
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 200,
      rawBody: "this is not JSON",
      times: 1,
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /@changeimpact\/core: npm attestation endpoint returned invalid JSON/u,
    );
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(0);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(1);
    expect(fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("fails immediately without retry on a mismatched provenance subject digest", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    const record = registry.seedRelease(
      CORE_PACKAGE,
      fixtureTarballBytes(fixture, CORE_PACKAGE),
      { latest: RELEASE_VERSION },
    );
    registry.setAttestationEndpoint(record.attestationUrl, {
      status: 200,
      body: buildProvenanceAttestationResponse(
        CORE_PACKAGE,
        RELEASE_VERSION,
        Buffer.from("different tarball bytes", "utf8"),
      ),
    });
    const clock = createFakeClock();
    const verifierCalls: unknown[] = [];
    const fetchImpl = createInstrumentedLocalhostFetch(registry);
    const { options } = createDirectCoreVerification(fixture, registry, clock, {
      fetchImpl,
      sigstoreVerifier: createValidSigstoreVerifier(verifierCalls),
    });

    await expect(verifyPublishedPackage(options)).rejects.toThrow(
      /@changeimpact\/core: npm SLSA provenance subject SHA-512 digest does not match the expected package artifact digest/u,
    );
    expect(clock.sleeps).toEqual([]);
    expect(verifierCalls).toHaveLength(0);
    const paths = fetchImpl.recordedUrls.map((url) =>
      decodeURIComponent(new URL(url).pathname),
    );
    expect(
      paths.filter((pathname) => pathname.startsWith("/-/npm/v1/attestations/")),
    ).toHaveLength(1);
  });
});

function decodedPathIncludes(parsed: URL, fragment: string): boolean {
  return decodeURIComponent(parsed.pathname).includes(fragment);
}

describe("post-publish visibility timeout and recovery pipeline", () => {
  it("times out without a second publish, then rerun skips verified core, publishes the remaining nine in order, and never uploads a package twice", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    const verifiedBundles: unknown[] = [];
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createValidSigstoreVerifier(verifiedBundles),
    });
    registry.addFault({
      kind: "packument",
      packageName: CORE_PACKAGE,
      status: 404,
      whenUploadsAtLeast: 1,
      times: Number.POSITIVE_INFINITY,
    });

    let caught: unknown;
    try {
      await harness.run({
        visibilityTimeoutMs: 60_000,
        visibilityInitialDelayMs: 15_000,
        visibilityMaxDelayMs: 30_000,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const timeoutMessage = (caught as Error).message;
    expect(timeoutMessage).toContain(
      "@changeimpact/core@1.0.0: npm accepted publication but availability could not be verified within 60000 ms",
    );
    expect(timeoutMessage).toContain("under npm malware scanning");
    expect(timeoutMessage).toContain("no second publish was attempted");
    expect(harness.calls).toHaveLength(1);
    expect(path.basename(harness.calls[0]?.args[1] ?? "")).toBe(
      tarballFileName(CORE_PACKAGE),
    );
    expect(registry.uploads.map((upload) => upload.name)).toEqual([CORE_PACKAGE]);
    expect(registry.requests.filter((request) => request.method === "PUT")).toHaveLength(1);
    for (const name of PUBLISH_ORDER.slice(1)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION], name).toBeUndefined();
    }
    expect(harness.clock.sleeps).toEqual([15_000, 30_000, 15_000]);
    expect(harness.clock.sleeps.reduce((total, ms) => total + ms, 0)).toBe(60_000);
    expect(verifiedBundles).toHaveLength(0);
    expect(harness.fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(harness.fetchImpl.origins()).toEqual([registry.origin]);
    expect(
      harness.fetchImpl.recordedUrls.some((url) => url.includes("registry.npmjs.org")),
    ).toBe(false);

    registry.clearFaults();
    const sleepCountBeforeRecovery = harness.clock.sleeps.length;
    const second = await harness.run();
    expect(second.result.plan.map((item: { action: string }) => item.action)).toEqual([
      "skip",
      ...PUBLISH_ORDER.slice(1).map(() => "publish"),
    ]);
    expect(second.result.results.map((item: { status: string }) => item.status)).toEqual([
      "skipped",
      ...PUBLISH_ORDER.slice(1).map(() => "published"),
    ]);
    expect(second.result.results.map((item: { name: string }) => item.name)).toEqual(
      PUBLISH_ORDER,
    );
    expect(second.result.plan[0]).toMatchObject({
      name: CORE_PACKAGE,
      action: "skip",
      provenancePredicate: "https://slsa.dev/provenance/v1",
    });
    expect(second.result.plan[0].attestationUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/-\/npm\/v1\/attestations\//u,
    );
    expect(harness.clock.sleeps).toHaveLength(sleepCountBeforeRecovery);
    expect(harness.calls).toHaveLength(10);
    expect(
      harness.calls.slice(1).map((call) => path.basename(call.args[1] ?? "")),
    ).toEqual(PUBLISH_ORDER.slice(1).map((name) => tarballFileName(name)));
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER);
    expect(new Set(registry.uploads.map((upload) => upload.name)).size).toBe(10);
    expect(verifiedBundles).toHaveLength(10);
    for (const name of PUBLISH_ORDER) {
      expect(registry.packages.get(name)?.["dist-tags"].latest, name).toBe(
        RELEASE_VERSION,
      );
      expect(
        registry.uploads.filter((upload) => upload.name === name),
        name,
      ).toHaveLength(1);
    }

    const third = await harness.run();
    expect(third.result.plan.every((item: { action: string }) => item.action === "skip")).toBe(
      true,
    );
    expect(
      third.result.results.every((item: { status: string }) => item.status === "skipped"),
    ).toBe(true);
    expect(third.result.results.map((item: { name: string }) => item.name)).toEqual(
      PUBLISH_ORDER,
    );
    expect(registry.uploads).toHaveLength(10);
    expect(harness.calls).toHaveLength(10);
    expect(harness.fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
  });

  it("recovery preflight verifies and skips already-visible core before publishing the remaining nine in dependency order", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    const verifiedBundles: unknown[] = [];
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createValidSigstoreVerifier(verifiedBundles),
    });

    const { result } = await harness.run();
    expect(result.plan[0]).toMatchObject({
      name: CORE_PACKAGE,
      action: "skip",
      provenancePredicate: "https://slsa.dev/provenance/v1",
    });
    expect(result.results[0]).toMatchObject({
      name: CORE_PACKAGE,
      status: "skipped",
    });
    expect(
      result.plan.slice(1).map((item: { action: string }) => item.action),
    ).toEqual(PUBLISH_ORDER.slice(1).map(() => "publish"));
    expect(
      result.results.slice(1).map((item: { status: string }) => item.status),
    ).toEqual(PUBLISH_ORDER.slice(1).map(() => "published"));
    expect(result.results.map((item: { name: string }) => item.name)).toEqual(
      PUBLISH_ORDER,
    );
    expect(harness.calls).toHaveLength(9);
    expect(
      harness.calls.map((call) => path.basename(call.args[1] ?? "")),
    ).toEqual(PUBLISH_ORDER.slice(1).map((name) => tarballFileName(name)));
    expect(registry.uploads.map((upload) => upload.name)).toEqual(
      PUBLISH_ORDER.slice(1),
    );
    const corePutRequests = registry.requests.filter(
      (request) =>
        request.method === "PUT" &&
        decodeURIComponent(new URL(request.url).pathname) === "/@changeimpact/core",
    );
    expect(corePutRequests).toHaveLength(0);
    expect(verifiedBundles).toHaveLength(10);
    expect(harness.clock.sleeps).toEqual([]);
    expect(harness.fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(harness.fetchImpl.origins()).toEqual([registry.origin]);
  });

  it("recovery preflight retries a transient attestation 503 and still cryptographically verifies and skips core", async () => {
    const fixture = buildReleaseFixture();
    const registry = await startMockRegistry();
    seedAllPlaceholders(registry);
    registry.seedRelease(CORE_PACKAGE, fixtureTarballBytes(fixture, CORE_PACKAGE), {
      latest: RELEASE_VERSION,
    });
    registry.addFault({
      kind: "attestation",
      packageName: CORE_PACKAGE,
      version: RELEASE_VERSION,
      status: 503,
      times: 1,
    });
    const verifiedBundles: unknown[] = [];
    const harness = createPipelineHarness(fixture, registry, {
      sigstoreVerifier: createValidSigstoreVerifier(verifiedBundles),
    });

    const { result } = await harness.run();
    expect(result.plan[0]).toMatchObject({
      name: CORE_PACKAGE,
      action: "skip",
      provenancePredicate: "https://slsa.dev/provenance/v1",
    });
    expect(result.results[0]).toMatchObject({
      name: CORE_PACKAGE,
      status: "skipped",
    });
    expect(
      result.results.slice(1).map((item: { status: string }) => item.status),
    ).toEqual(PUBLISH_ORDER.slice(1).map(() => "published"));
    expect(harness.clock.sleeps).toEqual([15_000]);
    expect(harness.calls).toHaveLength(9);
    expect(registry.uploads.map((upload) => upload.name)).toEqual(
      PUBLISH_ORDER.slice(1),
    );
    const corePutRequests = registry.requests.filter(
      (request) =>
        request.method === "PUT" &&
        decodeURIComponent(new URL(request.url).pathname) === "/@changeimpact/core",
    );
    expect(corePutRequests).toHaveLength(0);
    expect(verifiedBundles).toHaveLength(10);
    expect(harness.fetchImpl.hostnames()).toEqual(["127.0.0.1"]);
    expect(harness.fetchImpl.origins()).toEqual([registry.origin]);
  });
});

// ---------------------------------------------------------------------------
// Real npm CLI integration against localhost mock registry
// ---------------------------------------------------------------------------

function resolveNpmCliInvocation(): { command: string; prefixArgs: string[] } {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: process.execPath, prefixArgs: [candidate] };
  }
  return { command: "npm", prefixArgs: [] };
}

function createCleanNpmIntegrationEnv(
  paths: { npmrcPath: string; cacheDir: string; homeDir: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      /^(?:GITHUB_|ACTIONS_|CI$|GH_TOKEN$|NODE_AUTH_TOKEN$|NPM_TOKEN$|NPM_CONFIG_|npm_config_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|http_proxy$|https_proxy$|all_proxy$|no_proxy$)/u.test(
        name,
      )
    ) {
      continue;
    }
    env[name] = value;
  }
  env.HOME = paths.homeDir;
  env.USERPROFILE = paths.homeDir;
  env.NO_UPDATE_NOTIFIER = "1";
  env.npm_config_userconfig = paths.npmrcPath;
  env.npm_config_cache = paths.cacheDir;
  env.npm_config_provenance = "false";
  env.npm_config_update_notifier = "false";
  env.npm_config_audit = "false";
  env.npm_config_fund = "false";
  env.npm_config_loglevel = "warn";
  return env;
}

describe("real npm CLI against localhost mock registry", () => {
  it("publishes a synthetic tarball through the actual npm CLI with provenance disabled", async () => {
    const packageName = "@changeimpact/npm-cli-fixture";
    const manifest = {
      name: packageName,
      version: "1.0.0",
      description: "Synthetic package for localhost mock registry integration test",
      license: "MIT",
      main: "./dist/index.js",
      publishConfig: { access: "public" },
      engines: { node: ">=24" },
    };
    const tarballBytes = createSyntheticTarball([
      { path: "package.json", content: `${JSON.stringify(manifest, null, 2)}\n` },
      { path: "LICENSE", content: MIT_LICENSE },
      { path: "dist/index.js", content: "export const fixture = true;\n" },
    ]);
    const registry = await startMockRegistry();
    const workDir = makeTempDir("changeimpact-real-npm-");
    const tarballPath = path.join(workDir, "changeimpact-npm-cli-fixture-1.0.0.tgz");
    writeFileSync(tarballPath, tarballBytes);
    const homeDir = path.join(workDir, "home");
    const cacheDir = path.join(workDir, "npm-cache");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    const npmrcPath = path.join(workDir, ".npmrc");
    const registryPort = new URL(registry.url).port;
    writeFileSync(
      npmrcPath,
      [
        `registry=${registry.url}/`,
        `//127.0.0.1:${registryPort}/:_authToken=dummy-local-test-token`,
        `//127.0.0.1:${registryPort}/:always-auth=true`,
        "provenance=false",
        "access=public",
        "fund=false",
        "audit=false",
        "update-notifier=false",
        "",
      ].join("\n"),
      "utf8",
    );
    const env = createCleanNpmIntegrationEnv({ npmrcPath, cacheDir, homeDir });
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("ACTIONS_ID_TOKEN_REQUEST_URL");
    expect(env).not.toHaveProperty("NODE_AUTH_TOKEN");
    expect(env).not.toHaveProperty("NPM_TOKEN");
    expect(env.npm_config_provenance).toBe("false");

    const npmCli = resolveNpmCliInvocation();
    const args = [
      ...npmCli.prefixArgs,
      "publish",
      tarballPath,
      "--access",
      "public",
      "--tag",
      "latest",
      "--registry",
      `${registry.url}/`,
      "--userconfig",
      npmrcPath,
      "--cache",
      cacheDir,
      "--provenance=false",
      "--loglevel",
      "warn",
    ];
    const result = await defaultProcessRunner(npmCli.command, args, {
      cwd: workDir,
      env,
      shell: false,
    });
    expect(
      result.exitCode,
      `npm publish exited ${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    ).toBe(0);

    expect(registry.requests.length).toBeGreaterThan(0);
    expect(registry.requests.every((request) => request.hostname === "127.0.0.1")).toBe(true);
    expect([...new Set(registry.requests.map((request) => new URL(request.url).origin))]).toEqual([
      registry.origin,
    ]);
    expect(registry.uploads).toHaveLength(1);
    const upload = registry.uploads[0];
    if (upload === undefined) throw new Error("expected one upload");
    expect(upload.name).toBe(packageName);
    expect(upload.version).toBe("1.0.0");
    expect(upload.bytes.equals(tarballBytes)).toBe(true);
    expect(upload.sha256).toBe(sha256Hex(tarballBytes));
    expect(upload.integrity).toBe(sha512Sri(tarballBytes));
    expect(upload.shasum).toBe(sha1Hex(tarballBytes));
    expect(upload.bytes.equals(readFileSync(tarballPath))).toBe(true);
    const state = registry.packages.get(packageName);
    expect(state?.["dist-tags"].latest).toBe("1.0.0");
    expect(state?.versions["1.0.0"]?.name).toBe(packageName);
    expect(state?.versions["1.0.0"]?.version).toBe("1.0.0");
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Workflow gates and structure
// ---------------------------------------------------------------------------

interface GateContext {
  github: { event_name?: string; ref?: string };
  inputs: JsonRecord;
  vars: JsonRecord;
  needs?: JsonRecord;
}

function gateContext(mutate?: (context: GateContext) => void): GateContext {
  const context: GateContext = {
    github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
    inputs: {
      publish_existing_release: true,
      tag: "v1.0.0",
      confirm_release: "v1.0.0",
    },
    vars: { NPM_TRUSTED_PUBLISHING_ENABLED: "true" },
  };
  mutate?.(context);
  return context;
}

type ExpressionToken =
  | { kind: "op"; value: string }
  | { kind: "string"; value: string }
  | { kind: "path"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "eof" };

function tokenizeGitHubExpression(expression: string): ExpressionToken[] {
  const tokens: ExpressionToken[] = [];
  let index = 0;
  while (index < expression.length) {
    const character = expression[index] ?? "";
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    const two = expression.slice(index, index + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=") {
      tokens.push({ kind: "op", value: two });
      index += 2;
      continue;
    }
    if (character === "!") {
      tokens.push({ kind: "op", value: "!" });
      index += 1;
      continue;
    }
    if (character === "(" || character === ")" || character === ",") {
      tokens.push({ kind: "punct", value: character });
      index += 1;
      continue;
    }
    if (character === "'") {
      let value = "";
      index += 1;
      let closed = false;
      while (index < expression.length) {
        if (expression[index] === "'") {
          if (expression[index + 1] === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        value += expression[index] ?? "";
        index += 1;
      }
      if (!closed) throw new Error(`unterminated string literal in expression: ${expression}`);
      tokens.push({ kind: "string", value });
      continue;
    }
    const match =
      /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*/u.exec(
        expression.slice(index),
      );
    if (match !== null) {
      tokens.push({ kind: "path", value: match[0] });
      index += match[0].length;
      continue;
    }
    throw new Error(`unsupported expression token near: ${expression.slice(index)}`);
  }
  tokens.push({ kind: "eof" });
  return tokens;
}

function githubTruthy(value: unknown): boolean {
  if (value === false || value === null || value === undefined) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "string") return value.length > 0;
  return true;
}

function githubEquals(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return false;
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function resolveExpressionPath(pathText: string, context: JsonRecord): unknown {
  if (pathText === "true") return true;
  if (pathText === "false") return false;
  if (pathText === "null") return null;
  if (pathText === "undefined") return undefined;
  let current: unknown = context;
  for (const segment of pathText.split(".")) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function callExpressionFunction(name: string, args: unknown[]): unknown {
  if (name === "startsWith") {
    const [value, prefix] = args;
    return (
      typeof value === "string" &&
      typeof prefix === "string" &&
      value.toLowerCase().startsWith(prefix.toLowerCase())
    );
  }
  if (name === "failure") return false;
  if (name === "cancelled") return false;
  if (name === "success") return true;
  if (name === "always") return true;
  throw new Error(`unsupported expression function: ${name}`);
}

function evaluateGitHubExpression(
  expression: string,
  context: GateContext,
): unknown {
  const tokens = tokenizeGitHubExpression(expression);
  let position = 0;
  const peek = (): ExpressionToken => tokens[position] ?? { kind: "eof" };
  const advance = (): ExpressionToken => {
    const token = peek();
    position += 1;
    return token;
  };
  const expectPunct = (value: string): void => {
    const token = advance();
    if (token.kind !== "punct" || token.value !== value) {
      throw new Error(`expected '${value}' in expression: ${expression}`);
    }
  };

  function parseOr(): unknown {
    let left = parseAnd();
    while (peek().kind === "op" && (peek() as { value: string }).value === "||") {
      advance();
      const right = parseAnd();
      left = githubTruthy(left) ? left : right;
    }
    return left;
  }

  function parseAnd(): unknown {
    let left = parseEquality();
    while (peek().kind === "op" && (peek() as { value: string }).value === "&&") {
      advance();
      const right = parseEquality();
      left = githubTruthy(left) ? right : left;
    }
    return left;
  }

  function parseEquality(): unknown {
    let left = parseUnary();
    while (
      peek().kind === "op" &&
      ((peek() as { value: string }).value === "==" ||
        (peek() as { value: string }).value === "!=")
    ) {
      const operator = (advance() as { value: string }).value;
      const right = parseUnary();
      const equal = githubEquals(left, right);
      left = operator === "==" ? equal : !equal;
    }
    return left;
  }

  function parseUnary(): unknown {
    if (peek().kind === "op" && (peek() as { value: string }).value === "!") {
      advance();
      return !githubTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary(): unknown {
    const token = advance();
    if (token.kind === "punct" && token.value === "(") {
      const value = parseOr();
      expectPunct(")");
      return value;
    }
    if (token.kind === "string") return token.value;
    if (token.kind === "path") {
      if (peek().kind === "punct" && (peek() as { value: string }).value === "(") {
        advance();
        const args: unknown[] = [];
        if (!(peek().kind === "punct" && (peek() as { value: string }).value === ")")) {
          args.push(parseOr());
          while (peek().kind === "punct" && (peek() as { value: string }).value === ",") {
            advance();
            args.push(parseOr());
          }
        }
        expectPunct(")");
        return callExpressionFunction(token.value, args);
      }
      return resolveExpressionPath(token.value, context as unknown as JsonRecord);
    }
    throw new Error(`unexpected expression token in: ${expression}`);
  }

  const value = parseOr();
  if (peek().kind !== "eof") {
    throw new Error(`trailing tokens in expression: ${expression}`);
  }
  return value;
}

function extractJobBlock(workflow: string, jobId: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${jobId}:`);
  if (start === -1) throw new Error(`workflow job not found: ${jobId}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:$/u.test(lines[index] ?? "")) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function extractJobIf(workflow: string, jobId: string): string {
  const block = extractJobBlock(workflow, jobId);
  const match = /^ {4}if: \$\{\{ (.+) \}\}$/mu.exec(block);
  if (match === null) throw new Error(`job ${jobId} has no if expression`);
  return match[1] ?? "";
}

function extractWorkflowDispatchInput(workflow: string, inputName: string): string {
  const lines = workflow.split("\n");
  const dispatchIndex = lines.findIndex((line) => line === "  workflow_dispatch:");
  if (dispatchIndex === -1) throw new Error("workflow_dispatch trigger not found");
  const start = lines.findIndex(
    (line, index) => index > dispatchIndex && line === `      ${inputName}:`,
  );
  if (start === -1) throw new Error(`workflow_dispatch input not found: ${inputName}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() !== "" && !line.startsWith("        ")) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

describe("release workflow gates for publishing existing v1.0.0 assets", () => {
  const workflow = readFileSync(
    path.join(repoRoot, ".github/workflows/release.yml"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const existingJobBlock = extractJobBlock(workflow, "publish-existing-release");
  const existingJobIf = extractJobIf(workflow, "publish-existing-release");
  const buildJobIf = extractJobIf(workflow, "build-release");

  it("evaluates the publish-existing-release gate true only when all six gates hold", () => {
    expect(
      evaluateGitHubExpression(existingJobIf, gateContext()),
    ).toBe(true);

    const falseCases: Array<[string, GateContext]> = [
      ["push event", gateContext((ctx) => { ctx.github.event_name = "push"; })],
      ["pull_request event", gateContext((ctx) => { ctx.github.event_name = "pull_request"; })],
      ["missing event", gateContext((ctx) => { delete ctx.github.event_name; })],
      ["wrong branch", gateContext((ctx) => { ctx.github.ref = "refs/heads/develop"; })],
      ["tag ref", gateContext((ctx) => { ctx.github.ref = "refs/tags/v1.0.0"; })],
      ["missing ref", gateContext((ctx) => { delete ctx.github.ref; })],
      ["publish_existing_release false", gateContext((ctx) => { ctx.inputs.publish_existing_release = false; })],
      ["publish_existing_release missing", gateContext((ctx) => { delete ctx.inputs.publish_existing_release; })],
      ["publish_existing_release string false", gateContext((ctx) => { ctx.inputs.publish_existing_release = "false"; })],
      ["tag v1.0.1", gateContext((ctx) => { ctx.inputs.tag = "v1.0.1"; })],
      ["tag missing", gateContext((ctx) => { delete ctx.inputs.tag; })],
      ["confirm missing", gateContext((ctx) => { delete ctx.inputs.confirm_release; })],
      ["confirm empty", gateContext((ctx) => { ctx.inputs.confirm_release = ""; })],
      ["confirm wrong", gateContext((ctx) => { ctx.inputs.confirm_release = "v1.0.0-wrong"; })],
      ["variable unset", gateContext((ctx) => { ctx.vars = {}; })],
      ["variable string false", gateContext((ctx) => { ctx.vars.NPM_TRUSTED_PUBLISHING_ENABLED = "false"; })],
      ["variable boolean false", gateContext((ctx) => { ctx.vars.NPM_TRUSTED_PUBLISHING_ENABLED = false; })],
      ["variable missing property", gateContext((ctx) => { delete ctx.vars.NPM_TRUSTED_PUBLISHING_ENABLED; })],
    ];
    for (const [label, context] of falseCases) {
      expect(
        evaluateGitHubExpression(existingJobIf, context),
        label,
      ).toBe(false);
    }
  });

  it("evaluates the build-release gate for push tags and manual dispatch modes", () => {
    expect(
      evaluateGitHubExpression(
        buildJobIf,
        gateContext((ctx) => {
          ctx.github.event_name = "push";
          ctx.github.ref = "refs/tags/v1.0.0";
          ctx.inputs = {};
        }),
      ),
    ).toBe(true);
    expect(
      evaluateGitHubExpression(
        buildJobIf,
        gateContext((ctx) => {
          ctx.inputs = { publish_existing_release: false, tag: "v1.0.0" };
        }),
      ),
    ).toBe(true);
    expect(
      evaluateGitHubExpression(
        buildJobIf,
        gateContext((ctx) => {
          ctx.inputs = { tag: "v1.0.0" };
        }),
      ),
    ).toBe(true);
    expect(
      evaluateGitHubExpression(
        buildJobIf,
        gateContext((ctx) => {
          ctx.inputs = {
            publish_existing_release: true,
            tag: "v1.0.0",
            confirm_release: "v1.0.0",
          };
        }),
      ),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(
        buildJobIf,
        gateContext((ctx) => {
          ctx.github.ref = "refs/heads/develop";
          ctx.inputs = {
            publish_existing_release: true,
            tag: "v1.0.0",
            confirm_release: "v1.0.0",
          };
        }),
      ),
    ).toBe(false);
  });

  it("keeps publish and github-release conditions as exact push-tag-only expressions", () => {
    const publishIf = extractJobIf(workflow, "publish");
    const githubReleaseIf = extractJobIf(workflow, "github-release");
    expect(publishIf).toBe(
      "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')",
    );
    expect(githubReleaseIf).toBe(
      "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/') && !failure() && !cancelled() && needs.build-release.result == 'success' && needs.publish.result == 'success'",
    );
    const pushTag = gateContext((ctx) => {
      ctx.github.event_name = "push";
      ctx.github.ref = "refs/tags/v1.0.0";
      ctx.inputs = {};
      ctx.needs = {
        "build-release": { result: "success" },
        publish: { result: "success" },
      };
    });
    expect(evaluateGitHubExpression(publishIf, pushTag)).toBe(true);
    expect(evaluateGitHubExpression(githubReleaseIf, pushTag)).toBe(true);
    expect(
      evaluateGitHubExpression(
        publishIf,
        gateContext((ctx) => { ctx.github.ref = "refs/heads/main"; }),
      ),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(
        publishIf,
        gateContext((ctx) => { ctx.github.ref = "refs/tags/v1.0.0"; ctx.github.event_name = "workflow_dispatch"; }),
      ),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(
        githubReleaseIf,
        gateContext((ctx) => { ctx.github.ref = "refs/tags/v1.0.0"; ctx.github.event_name = "workflow_dispatch"; }),
      ),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(
        githubReleaseIf,
        gateContext((ctx) => {
          ctx.github.event_name = "push";
          ctx.github.ref = "refs/tags/v1.0.0";
          ctx.needs = {
            "build-release": { result: "success" },
            publish: { result: "failure" },
          };
        }),
      ),
    ).toBe(false);
  });

  it("keeps the manual existing-release job least-privilege and rebuild-free", () => {
    expect(existingJobBlock).toContain("    runs-on: ubuntu-latest");
    expect(existingJobBlock).toMatch(
      / {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}steps:/u,
    );
    expect(existingJobBlock).not.toContain("contents: write");
    expect(existingJobBlock).not.toContain("attestations: write");
    expect(existingJobBlock).not.toContain("actions: write");
    expect(existingJobBlock).toMatch(
      /uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n {8}with:\n {10}persist-credentials: false/u,
    );
    expect(existingJobBlock).toMatch(
      / {4}concurrency:\n {6}group: npm-publish-existing-v1\.0\.0\n {6}cancel-in-progress: false/u,
    );
    expect(existingJobBlock).toContain("    timeout-minutes: 360");
    for (const forbidden of [
      "pnpm",
      "upload-artifact",
      "download-artifact",
      "attest-build-provenance",
      "gh release",
      "--clobber",
    ]) {
      expect(existingJobBlock, forbidden).not.toContain(forbidden);
    }
    expect(existingJobBlock).not.toMatch(/\bbuild\b/u);
    expect(existingJobBlock).not.toMatch(/\b(?:upload|download|attest)\b/iu);
    expect(existingJobBlock).toContain(
      "node scripts/release/publish-existing-release.mjs --assets-dir",
    );
    expect(existingJobBlock).toContain("NPM_TRUSTED_PUBLISHING_ENABLED");
    expect(existingJobBlock).toContain("REQUESTED_RELEASE_TAG");
    expect(existingJobBlock).toContain("CONFIRM_RELEASE");
    expect(existingJobBlock).toContain('PUBLISH_VISIBILITY_TIMEOUT_MS: "1800000"');
    expect(existingJobBlock).not.toContain("NPM_TOKEN");
    expect(existingJobBlock).not.toContain("NODE_AUTH_TOKEN");
  });

  it("defines the publish_existing_release boolean input and confirm_release input", () => {
    const publishExistingInput = extractWorkflowDispatchInput(
      workflow,
      "publish_existing_release",
    );
    expect(publishExistingInput).toContain("publish_existing_release:");
    expect(publishExistingInput).toMatch(/^ {8}required: true$/mu);
    expect(publishExistingInput).toMatch(/^ {8}default: false$/mu);
    expect(publishExistingInput).toMatch(/^ {8}type: boolean$/mu);

    const confirmInput = extractWorkflowDispatchInput(workflow, "confirm_release");
    expect(confirmInput).toContain("confirm_release:");
    expect(confirmInput).toMatch(/^ {8}required: false$/mu);
    expect(confirmInput).toMatch(/^ {8}default: ""$/mu);
    expect(confirmInput).toMatch(/^ {8}type: string$/mu);

    const tagInput = extractWorkflowDispatchInput(workflow, "tag");
    expect(tagInput).toMatch(/^ {8}required: true$/mu);
    expect(tagInput).toMatch(/^ {8}default: "v1\.0\.0"$/mu);
    expect(tagInput).toMatch(/^ {8}type: string$/mu);
  });

  it("contains no forbidden long-lived token strings in release.yml", () => {
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/u);
    expect(workflow).not.toMatch(
      /\b(?:npm_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/u,
    );
  });
});

// ---------------------------------------------------------------------------
// CLI/environment helpers and provenance summary
// ---------------------------------------------------------------------------

describe("publish-existing-release CLI helpers and summary", () => {
  it("validates the manual workflow CLI environment strictly", () => {
    const validEnv: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "Aliahasan399/ChangeImpact",
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
      REQUESTED_RELEASE_TAG: "v1.0.0",
      CONFIRM_RELEASE: "v1.0.0",
      GH_TOKEN: "github-only-token",
    };
    expect(validateCliEnvironment(validEnv)).toMatchObject({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      REQUESTED_RELEASE_TAG: "v1.0.0",
      CONFIRM_RELEASE: "v1.0.0",
    });
    expect(validateCliEnvironment({ ...validEnv, GH_TOKEN: undefined, GITHUB_TOKEN: "alt" })).toMatchObject({
      GITHUB_REPOSITORY: "Aliahasan399/ChangeImpact",
    });
    for (const [key, value] of [
      ["GITHUB_EVENT_NAME", "push"],
      ["GITHUB_REF", "refs/tags/v1.0.0"],
      ["GITHUB_REPOSITORY", "someone/else"],
      ["NPM_TRUSTED_PUBLISHING_ENABLED", "false"],
      ["REQUESTED_RELEASE_TAG", "v1.0.1"],
      ["CONFIRM_RELEASE", ""],
    ] as const) {
      expect(() => validateCliEnvironment({ ...validEnv, [key]: value }), key).toThrow(
        new RegExp(`${key} must equal`, "u"),
      );
    }
    expect(() => validateCliEnvironment({ ...validEnv, GH_TOKEN: undefined })).toThrow(
      /GH_TOKEN or GITHUB_TOKEN is required/u,
    );
    expect(() =>
      validateCliEnvironment({ ...validEnv, NPM_TOKEN: "forbidden" }),
    ).toThrow(/forbidden environment variable must not be present: NPM_TOKEN/u);
  });

  it("parses --assets-dir arguments strictly", () => {
    expect(parseCliArgs(["--assets-dir", "release-assets"])).toEqual({
      assetsDir: path.resolve("release-assets"),
    });
    expect(parseCliArgs(["--assets-dir=/tmp/release-assets"])).toEqual({
      assetsDir: path.resolve("/tmp/release-assets"),
    });
    expect(() => parseCliArgs([])).toThrow(/--assets-dir <directory> is required/u);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/unknown CLI argument: --unknown/u);
    expect(() =>
      parseCliArgs(["--assets-dir", "a", "--assets-dir", "b"]),
    ).toThrow(/--assets-dir may only be provided once/u);
    expect(() => parseCliArgs(["--assets-dir"])).toThrow(
      /--assets-dir requires a directory path/u,
    );
  });

  it("strips GitHub-only env from subprocesses and rejects long-lived npm tokens", () => {
    const sanitized = createSubprocessEnv({
      PATH: "/usr/bin",
      GH_TOKEN: "github-only",
      GITHUB_TOKEN: "github-only-2",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
    });
    expect(sanitized).toEqual({
      PATH: "/usr/bin",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
    });
    expect(sanitized).not.toHaveProperty("GH_TOKEN");
    expect(sanitized).not.toHaveProperty("GITHUB_TOKEN");
    expect(() => createSubprocessEnv({ NODE_AUTH_TOKEN: "x" })).toThrow(
      /forbidden environment variable must not be present: NODE_AUTH_TOKEN/u,
    );
    expect(() => createSubprocessEnv({ NPM_TOKEN: "x" })).toThrow(
      /forbidden environment variable must not be present: NPM_TOKEN/u,
    );
  });

  it("parses the configurable visibility timeout environment value strictly", () => {
    expect(parseVisibilityTimeoutMs(undefined)).toBe(PUBLISH_VISIBILITY_TIMEOUT_MS);
    expect(parseVisibilityTimeoutMs("")).toBe(PUBLISH_VISIBILITY_TIMEOUT_MS);
    expect(parseVisibilityTimeoutMs("1800000")).toBe(1_800_000);
    expect(parseVisibilityTimeoutMs(" 45000 ")).toBe(45_000);
    for (const invalid of ["0", "-1", "1.5", "abc", "Infinity", "9007199254740992"]) {
      expect(() => parseVisibilityTimeoutMs(invalid), invalid).toThrow(
        /PUBLISH_VISIBILITY_TIMEOUT_MS must be a positive integer number of milliseconds/u,
      );
    }
  });

  it("enforces Node major 24 and exact npm 11.21.3 runtime", async () => {
    const verified = await verifyRuntime({
      nodeVersion: "v24.24.0",
      npmVersion: "11.21.3",
    });
    expect(verified).toEqual({
      nodeVersion: "v24.24.0",
      nodeMajor: 24,
      npmVersion: "11.21.3",
    });
    await expect(
      verifyRuntime({ nodeVersion: "20.19.0", npmVersion: "11.21.3" }),
    ).rejects.toThrow(/Node major must be 24/u);
    await expect(
      verifyRuntime({ nodeVersion: "24.24.0", npmVersion: "11.21.2" }),
    ).rejects.toThrow(/npm version must be exactly 11\.21\.3/u);
  });

  it("generates a provenance summary that distinguishes npm publication from the original build", () => {
    const attestationUrl =
      "https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fcore@1.0.0";
    const summary = generateProvenanceSummary({
      runtime,
      publishWorkflowRunUrl,
      publishSourceCommit,
      results: [
        {
          name: "@changeimpact/core",
          status: "published",
          sha256: EXPECTED_PACKAGE_SHA256["@changeimpact/core"],
          attestationUrl,
        },
      ],
    });
    expect(summary).toContain(
      "# ChangeImpact v1.0.0 existing release asset publication",
    );
    expect(summary).toContain(PROVENANCE_DISTINCTION_STATEMENT);
    expect(summary).toContain("`485891791`");
    expect(summary).toContain("`49ab509f033279fd8133bb29c768a5c87affc45f`");
    expect(summary).toContain(
      "`69b2e819505f5548ea9dbdade2b634e4e17137f3`",
    );
    expect(summary).toContain("actions/runs/49985528305");
    expect(summary).toContain("actions/runs/77777777777");
    expect(summary).toContain(publishSourceCommit);
    expect(summary).toContain("| `@changeimpact/core` | published |");
    expect(summary).toContain(EXPECTED_PACKAGE_SHA256["@changeimpact/core"] ?? "");
    expect(summary).toContain(`[npm attestation](${attestationUrl})`);
    expect(summary).toContain("npm audit signatures");
    expect(summary).toContain(
      "gh attestation verify changeimpact-cli-1.0.0.tgz --repo Aliahasan399/ChangeImpact",
    );
  });
});
