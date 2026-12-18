import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CLI_CLOSURE,
  RELEASE_VERSION,
  tarballFileName,
} from "../scripts/release/cli-closure.mjs";
import {
  EXPECTED_NODE_MAJOR,
  EXPECTED_NPM_VERSION,
  EXPECTED_PACKAGE_BYTES,
  EXPECTED_PACKAGE_SHA256,
  EXPECTED_PLACEHOLDER_VERSION,
  EXPECTED_RELEASE_ASSET_INTEGRITY,
  EXPECTED_RELEASE_ASSETS,
  EXPECTED_RELEASE_COMMIT,
  EXPECTED_RELEASE_ID,
  EXPECTED_RELEASE_TAG,
  EXPECTED_REPOSITORY,
  EXPECTED_TAG_OBJECT_SHA,
  ORIGINAL_BUILD_RUN_ID,
  PROVENANCE_DISTINCTION_STATEMENT,
  PUBLIC_REGISTRY_URL,
  PUBLISH_ORDER,
  RELEASE_IDENTITY_API_PATHS,
  downloadReleaseAssets,
  generateProvenanceSummary,
  parseCliArgs,
  parseTarBuffer,
  planRegistryPublications,
  publishExistingRelease,
  readPackageManifestFromTarball,
  sha1Hex,
  sha256Hex,
  sha512Sri,
  validateCliEnvironment,
  validateExistingReleaseAssets,
  verifyPublishedPackage,
  verifyReleaseIdentity,
  verifyRuntime,
} from "../scripts/release/publish-existing-release.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

interface ClosureEntry {
  name: string;
  dir: string;
  requiredFiles: readonly string[];
}

const CLOSURE = CLI_CLOSURE as readonly ClosureEntry[];
const FIXTURE_DEPENDENCIES: Record<string, Record<string, string>> = {
  "@changeimpact/core": { zod: "4.6.7" },
  "@changeimpact/repo-intel": {
    "@changeimpact/core": RELEASE_VERSION,
    ignore: "7.0.17",
    picomatch: "4.0.7",
  },
  "@changeimpact/analyzer-ts": {
    "@changeimpact/core": RELEASE_VERSION,
    typescript: "6.0.3",
  },
  "@changeimpact/git-intel": { "@changeimpact/core": RELEASE_VERSION },
  "@changeimpact/report": {
    "@changeimpact/core": RELEASE_VERSION,
    zod: "4.6.7",
  },
  "@changeimpact/engine": {
    "@changeimpact/analyzer-ts": RELEASE_VERSION,
    "@changeimpact/core": RELEASE_VERSION,
    "@changeimpact/git-intel": RELEASE_VERSION,
    "@changeimpact/report": RELEASE_VERSION,
    "@changeimpact/repo-intel": RELEASE_VERSION,
  },
  "@changeimpact/ai": {
    "@changeimpact/core": RELEASE_VERSION,
    "@changeimpact/report": RELEASE_VERSION,
    zod: "4.6.7",
  },
  "@changeimpact/server-store": {
    "@changeimpact/core": RELEASE_VERSION,
    zod: "4.6.7",
  },
  "@changeimpact/postgres-store": {
    "@changeimpact/core": RELEASE_VERSION,
    "@changeimpact/server-store": RELEASE_VERSION,
    "@prisma/adapter-pg": "7.10.1",
    "@prisma/client": "7.10.1",
    bullmq: "6.7.15",
    ioredis: "5.11.1",
    pg: "8.23.1",
    zod: "4.6.7",
  },
  "@changeimpact/cli": {
    "@changeimpact/ai": RELEASE_VERSION,
    "@changeimpact/analyzer-ts": RELEASE_VERSION,
    "@changeimpact/core": RELEASE_VERSION,
    "@changeimpact/engine": RELEASE_VERSION,
    "@changeimpact/git-intel": RELEASE_VERSION,
    "@changeimpact/postgres-store": RELEASE_VERSION,
    "@changeimpact/report": RELEASE_VERSION,
    "@changeimpact/repo-intel": RELEASE_VERSION,
    "@changeimpact/server-store": RELEASE_VERSION,
    commander: "15.1.0",
    typescript: "6.0.3",
    zod: "4.6.7",
  },
};

interface FixtureManifest {
  schemaVersion: string;
  version: string;
  packages: Array<{
    name: string;
    version: string;
    tarball: string;
    bytes: number;
    sha256: string;
  }>;
}

interface Fixture {
  dir: string;
  integrity: Record<string, { bytes: number; sha256: string }>;
  allowlist: Record<string, string>;
  manifest: FixtureManifest;
}

interface TarInputEntry {
  name: string;
  data: Buffer | string;
  mode?: number;
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const digits = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  buffer.write(digits, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function buildTarBuffer(entries: readonly TarInputEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    if (Buffer.byteLength(entry.name, "utf8") > 100) {
      throw new Error(`fixture tar entry name is too long: ${entry.name}`);
    }
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    writeTarOctal(header, 100, 8, entry.mode ?? 0o644);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, data.length);
    writeTarOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    blocks.push(header, data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function buildPackageManifest(
  entry: ClosureEntry,
  overrides: { name?: string; version?: string } = {},
): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    name: overrides.name ?? entry.name,
    version: overrides.version ?? RELEASE_VERSION,
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    files: ["dist", "!dist/**/*.map", "!dist/.tsbuildinfo"],
    license: "MIT",
    engines: { node: ">=24" },
    publishConfig: { access: "public" },
    repository: {
      type: "git",
      url: "git+https://github.com/Aliahasan399/ChangeImpact.git",
      directory: entry.dir,
    },
    dependencies: { ...(FIXTURE_DEPENDENCIES[entry.name] ?? {}) },
  };
  if (entry.name === "@changeimpact/cli") {
    manifest["bin"] = { changeimpact: "./dist/index.js" };
  }
  return manifest;
}

function buildTarballForManifest(
  manifest: Record<string, unknown>,
  files: readonly TarInputEntry[],
): Buffer {
  const entries: TarInputEntry[] = [
    { name: "package/package.json", data: `${JSON.stringify(manifest, null, 2)}\n` },
    ...files,
  ];
  return gzipSync(buildTarBuffer(entries), { level: 9 });
}

function buildPackageTarball(
  entry: ClosureEntry,
  overrides: { name?: string; version?: string } = {},
): Buffer {
  const manifest = buildPackageManifest(entry, overrides);
  const files: TarInputEntry[] = [
    { name: "package/LICENSE", data: "MIT License\n\nCopyright (c) ChangeImpact fixture\n" },
    { name: "package/README.md", data: `# ${String(manifest["name"])}\n` },
    {
      name: "package/dist/index.js",
      data:
        entry.name === "@changeimpact/cli"
          ? "#!/usr/bin/env node\nconsole.log('fixture');\n"
          : "export const fixture = true;\n",
    },
    { name: "package/dist/index.d.ts", data: "export declare const fixture: boolean;\n" },
  ];
  if (entry.name === "@changeimpact/core") {
    files.push(
      { name: "package/dist/api.js", data: "export const fixtureApi = true;\n" },
      { name: "package/dist/api.d.ts", data: "export declare const fixtureApi: boolean;\n" },
    );
  }
  if (entry.name === "@changeimpact/postgres-store") {
    files.push(
      {
        name: "package/dist/generated/client/client.js",
        data: "export const fixturePrismaClient = true;\n",
      },
      {
        name: "package/dist/generated/client/internal/class.js",
        data: "export class FixturePrismaClass {}\n",
      },
    );
  }
  return buildTarballForManifest(manifest, files);
}

function collectFixture(dir: string): Fixture {
  const integrity: Record<string, { bytes: number; sha256: string }> = {};
  for (const name of readdirSync(dir).sort()) {
    const bytes = readFileSync(path.join(dir, name));
    integrity[name] = { bytes: bytes.length, sha256: sha256Hex(bytes) };
  }
  const allowlist: Record<string, string> = {};
  for (const entry of CLOSURE) {
    const info = integrity[tarballFileName(entry.name)];
    if (info === undefined) throw new Error(`fixture missing tarball for ${entry.name}`);
    allowlist[entry.name] = info.sha256;
  }
  const manifest = JSON.parse(
    readFileSync(path.join(dir, "cli-packages-manifest.json"), "utf8"),
  ) as FixtureManifest;
  return { dir, integrity, allowlist, manifest };
}

function rebuildDerivedFixtureFiles(dir: string): Fixture {
  const packages = CLOSURE.map((entry) => {
    const fileName = tarballFileName(entry.name);
    const bytes = readFileSync(path.join(dir, fileName));
    return {
      name: entry.name,
      version: RELEASE_VERSION,
      tarball: fileName,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    };
  });
  writeFileSync(
    path.join(dir, "cli-packages-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: "changeimpact-cli-packages@1.0",
        version: RELEASE_VERSION,
        packages,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const names = readdirSync(dir)
    .filter((name) => name !== "SHA256SUMS")
    .sort();
  const lines = names.map(
    (name) => `${sha256Hex(readFileSync(path.join(dir, name)))}  ${name}`,
  );
  writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
  return collectFixture(dir);
}

function createSyntheticFixture(dir: string): Fixture {
  mkdirSync(dir, { recursive: true });
  for (const entry of CLOSURE) {
    writeFileSync(
      path.join(dir, tarballFileName(entry.name)),
      buildPackageTarball(entry),
    );
  }
  writeFileSync(
    path.join(dir, "license-report.json"),
    `${JSON.stringify(
      {
        schemaVersion: "changeimpact-license-audit@1",
        fixture: "synthetic-local-test",
        summary: { dependencies: 0, failures: 0, exceptions: 0, skippedOptional: 0 },
        packages: [],
        failures: [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(dir, "changeimpact-cli-1.0.0.cdx.json"),
    `${JSON.stringify(
      {
        bomFormat: "CycloneDX",
        specVersion: "1.6",
        version: 1,
        metadata: { component: { type: "application", name: "synthetic-fixture" } },
        components: [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(dir, "cli-packages-manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: "changeimpact-cli-packages@1.0",
        version: RELEASE_VERSION,
        packages: [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(path.join(dir, "SHA256SUMS"), "", "utf8");
  return rebuildDerivedFixtureFiles(dir);
}

let templateDir = "";
const tempDirs: string[] = [];
const openRegistries: MockRegistry[] = [];

function newTempDir(prefix = "changeimpact-publish-existing-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function freshFixture(): Fixture {
  const dir = newTempDir("changeimpact-release-fixture-");
  for (const name of readdirSync(templateDir)) {
    cpSync(path.join(templateDir, name), path.join(dir, name));
  }
  return collectFixture(dir);
}

function readPackageManifestFromBuffer(bytes: Buffer): Record<string, unknown> {
  const tarBuffer = gunzipSync(bytes);
  const entry = parseTarBuffer(tarBuffer).find(
    (candidate) => candidate.name === "package/package.json",
  );
  if (entry === undefined) throw new Error("fixture tarball has no package/package.json");
  return JSON.parse(entry.data.toString("utf8")) as Record<string, unknown>;
}

interface MockVersionRecord {
  tarball: Buffer;
  integrityOverride?: string;
  shasumOverride?: string;
  tarballUrlOverride?: string;
  attestations?: Record<string, unknown> | null;
}

interface MockPackageState {
  versions: Record<string, MockVersionRecord>;
  distTags: Record<string, string>;
}

interface UploadRecord {
  name: string;
  version: string;
  bytes: Buffer;
  sha256: string;
}

interface MockPublishedOptions {
  attestations?: Record<string, unknown> | null;
  integrityOverride?: string;
  shasumOverride?: string;
  tarballUrlOverride?: string;
  latest?: string;
}

class MockRegistry {
  readonly packages = new Map<string, MockPackageState>();
  readonly uploads: UploadRecord[] = [];
  readonly requests: string[] = [];
  private server: Server | null = null;
  private base = "";

  get baseUrl(): string {
    return this.base;
  }

  get port(): number {
    const address = this.server?.address();
    if (address === null || address === undefined || typeof address === "string") {
      return 0;
    }
    return address.port;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server = server;
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("mock registry failed to bind a localhost port");
    }
    this.base = `http://127.0.0.1:${address.port}/`;
    openRegistries.push(this);
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  ensurePackage(name: string): MockPackageState {
    let state = this.packages.get(name);
    if (state === undefined) {
      state = { versions: {}, distTags: {} };
      this.packages.set(name, state);
    }
    return state;
  }

  validAttestations(name: string, version: string): Record<string, unknown> {
    return {
      url: `${this.base}-/npm/v1/attestations/${encodeURIComponent(`${name}@${version}`)}`,
      provenance: { predicateType: "https://slsa.dev/provenance/v1" },
    };
  }

  setPlaceholder(name: string): void {
    const state = this.ensurePackage(name);
    state.versions[EXPECTED_PLACEHOLDER_VERSION] = {
      tarball: Buffer.from(`placeholder:${name}`, "utf8"),
    };
    state.distTags["latest"] = EXPECTED_PLACEHOLDER_VERSION;
  }

  setPublishedFromBytes(name: string, bytes: Buffer, options: MockPublishedOptions = {}): void {
    const state = this.ensurePackage(name);
    state.versions[RELEASE_VERSION] = {
      tarball: bytes,
      ...(options.attestations === undefined
        ? { attestations: this.validAttestations(name, RELEASE_VERSION) }
        : { attestations: options.attestations }),
      ...(options.integrityOverride === undefined
        ? {}
        : { integrityOverride: options.integrityOverride }),
      ...(options.shasumOverride === undefined ? {} : { shasumOverride: options.shasumOverride }),
      ...(options.tarballUrlOverride === undefined
        ? {}
        : { tarballUrlOverride: options.tarballUrlOverride }),
    };
    state.distTags["latest"] = options.latest ?? RELEASE_VERSION;
  }

  addPublishedBytes(name: string, bytes: Buffer): void {
    const state = this.ensurePackage(name);
    state.versions[RELEASE_VERSION] = {
      tarball: bytes,
      attestations: this.validAttestations(name, RELEASE_VERSION),
    };
    state.distTags["latest"] = RELEASE_VERSION;
    this.uploads.push({
      name,
      version: RELEASE_VERSION,
      bytes,
      sha256: sha256Hex(bytes),
    });
  }

  setUnexpectedVersion(name: string, version: string): void {
    const state = this.ensurePackage(name);
    state.versions[version] = {
      tarball: Buffer.from(`unexpected:${name}@${version}`, "utf8"),
      attestations: this.validAttestations(name, version),
    };
  }

  setLatest(name: string, tag: string): void {
    const state = this.ensurePackage(name);
    state.distTags["latest"] = tag;
  }

  private buildPackument(name: string, state: MockPackageState): Record<string, unknown> {
    const versions: Record<string, unknown> = {};
    for (const [version, record] of Object.entries(state.versions)) {
      const dist: Record<string, unknown> = {
        integrity: record.integrityOverride ?? sha512Sri(record.tarball),
        shasum: record.shasumOverride ?? sha1Hex(record.tarball),
        tarball:
          record.tarballUrlOverride ??
          `${this.base}tarballs/${encodeURIComponent(name)}/${encodeURIComponent(version)}.tgz`,
      };
      if (record.attestations !== undefined && record.attestations !== null) {
        dist["attestations"] = record.attestations;
      }
      versions[version] = { name, version, dist };
    }
    return {
      name,
      "dist-tags": { ...state.distTags },
      versions,
    };
  }

  private async readRequestBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks);
    if (String(request.headers["content-encoding"] ?? "").toLowerCase() === "gzip") {
      return gunzipSync(raw);
    }
    return raw;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", this.base);
      const pathname = url.pathname;
      this.requests.push(`${method} ${url.pathname}`);

      if (method === "GET" && pathname === "/-/whoami") {
        this.sendJson(response, 200, { username: "fixture" });
        return;
      }

      const rawPath = pathname.replace(/^\/+/u, "");
      if (method === "GET" && rawPath.startsWith("tarballs/")) {
        const parts = rawPath.split("/");
        const packageName = decodeURIComponent(parts[1] ?? "");
        const fileName = parts.slice(2).join("/");
        const version = decodeURIComponent(fileName.replace(/\.tgz$/u, ""));
        const record = this.packages.get(packageName)?.versions[version];
        if (record === undefined) {
          this.sendJson(response, 404, { error: "tarball not found" });
          return;
        }
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(record.tarball.length),
        });
        response.end(record.tarball);
        return;
      }

      const packageName = decodeURIComponent(rawPath);
      const isScopedPackage =
        packageName.startsWith("@changeimpact/") && packageName.split("/").length === 2;

      if (method === "GET" && isScopedPackage) {
        const state = this.packages.get(packageName);
        if (state === undefined) {
          this.sendJson(response, 404, { error: "Not found" });
          return;
        }
        this.sendJson(response, 200, this.buildPackument(packageName, state));
        return;
      }

      if (method === "PUT" && isScopedPackage) {
        const body = JSON.parse((await this.readRequestBody(request)).toString("utf8")) as Record<
          string,
          unknown
        >;
        const attachments = body["_attachments"];
        if (attachments === null || typeof attachments !== "object") {
          this.sendJson(response, 400, { error: "missing _attachments" });
          return;
        }
        const attachment = Object.values(attachments as Record<string, unknown>)[0] as
          | { data?: unknown }
          | undefined;
        if (typeof attachment?.data !== "string") {
          this.sendJson(response, 400, { error: "missing attachment data" });
          return;
        }
        const bytes = Buffer.from(attachment.data, "base64");
        const manifest = readPackageManifestFromBuffer(bytes);
        const name = String(manifest["name"]);
        const version = String(manifest["version"]);
        const state = this.ensurePackage(name);
        if (Object.prototype.hasOwnProperty.call(state.versions, version)) {
          this.sendJson(response, 409, { error: "version already exists" });
          return;
        }
        state.versions[version] = {
          tarball: bytes,
          attestations: this.validAttestations(name, version),
        };
        state.distTags["latest"] = version;
        this.uploads.push({ name, version, bytes, sha256: sha256Hex(bytes) });
        this.sendJson(response, 201, { ok: true, id: name, rev: `1-${this.uploads.length}` });
        return;
      }

      this.sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (!response.headersSent) {
        this.sendJson(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      } else {
        response.end();
      }
    }
  }

  private sendJson(response: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text)),
    });
    response.end(text);
  }
}

async function startRegistry(): Promise<MockRegistry> {
  const registry = new MockRegistry();
  await registry.start();
  return registry;
}

function setAllPlaceholders(registry: MockRegistry): void {
  for (const name of PUBLISH_ORDER) registry.setPlaceholder(name);
}

function setAllPublished(registry: MockRegistry, fixture: Fixture): void {
  for (const entry of CLOSURE) {
    registry.setPublishedFromBytes(
      entry.name,
      readFileSync(path.join(fixture.dir, tarballFileName(entry.name))),
    );
  }
}

interface GitHubStubOverrides {
  release?: Record<string, unknown>;
  tagRef?: Record<string, unknown>;
  tagObject?: Record<string, unknown>;
  assets?: Array<Record<string, unknown>>;
}

interface GitHubStub {
  release: Record<string, unknown>;
  tagRef: Record<string, unknown>;
  tagObject: Record<string, unknown>;
  getJson(apiPath: string): Promise<unknown>;
  downloadAsset(assetUrl: string): Promise<Buffer>;
}

function createGitHubStub(
  fixture: Fixture,
  overrides: GitHubStubOverrides = {},
): GitHubStub {
  const assets =
    overrides.assets ??
    EXPECTED_RELEASE_ASSETS.map((name, index) => {
      const info = fixture.integrity[name];
      if (info === undefined) throw new Error(`fixture missing asset ${name}`);
      return {
        id: 894219000 + index,
        name,
        size: info.bytes,
        digest: `sha256:${info.sha256}`,
        url: `https://api.github.com/repos/${EXPECTED_REPOSITORY}/releases/assets/${894219000 + index}`,
      };
    });
  const release: Record<string, unknown> = {
    id: EXPECTED_RELEASE_ID,
    tag_name: EXPECTED_RELEASE_TAG,
    draft: false,
    prerelease: false,
    // Deliberately wrong/irrelevant: the script must not trust target_commitish.
    target_commitish: "ignored-not-the-source-of-truth",
    assets,
    ...(overrides.release ?? {}),
  };
  const tagRef: Record<string, unknown> = {
    ref: `refs/tags/${EXPECTED_RELEASE_TAG}`,
    object: { type: "tag", sha: EXPECTED_TAG_OBJECT_SHA },
    ...(overrides.tagRef ?? {}),
  };
  const tagObject: Record<string, unknown> = {
    tag: EXPECTED_RELEASE_TAG,
    object: { type: "commit", sha: EXPECTED_RELEASE_COMMIT },
    ...(overrides.tagObject ?? {}),
  };
  return {
    release,
    tagRef,
    tagObject,
    async getJson(apiPath: string): Promise<unknown> {
      if (apiPath === RELEASE_IDENTITY_API_PATHS.release) return release;
      if (apiPath === RELEASE_IDENTITY_API_PATHS.tagRef) return tagRef;
      if (apiPath === RELEASE_IDENTITY_API_PATHS.tagObject) return tagObject;
      throw new Error(`unexpected GitHub API path: ${apiPath}`);
    },
    async downloadAsset(assetUrl: string): Promise<Buffer> {
      const asset = (release["assets"] as Array<Record<string, unknown>>).find(
        (candidate) => candidate["url"] === assetUrl,
      );
      if (asset === undefined || typeof asset["name"] !== "string") {
        throw new Error(`unexpected GitHub asset URL: ${assetUrl}`);
      }
      return readFileSync(path.join(fixture.dir, asset["name"]));
    },
  };
}

interface PublishCall {
  command: string;
  args: string[];
  cwd: string | undefined;
  env: Record<string, string | undefined>;
  shell: boolean;
}

function createPublishRunner(
  registry: MockRegistry,
  options: { failOnCall?: number } = {},
): {
  runner: (
    command: string,
    args: string[],
    opts?: Record<string, unknown>,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  calls: PublishCall[];
} {
  const calls: PublishCall[] = [];
  let publishIndex = 0;
  const runner = async (
    command: string,
    args: string[],
    opts: Record<string, unknown> = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    if (command === "npm" && args[0] === "publish") {
      publishIndex += 1;
      calls.push({
        command,
        args: [...args],
        cwd: typeof opts["cwd"] === "string" ? opts["cwd"] : undefined,
        env:
          opts["env"] !== null && typeof opts["env"] === "object"
            ? (opts["env"] as Record<string, string | undefined>)
            : {},
        shell: opts["shell"] === true,
      });
      if (options.failOnCall !== undefined && publishIndex === options.failOnCall) {
        return { exitCode: 1, stdout: "", stderr: "simulated registry publish failure" };
      }
      const tarballPath = args[1];
      if (tarballPath === undefined) throw new Error("publish call missing tarball path");
      const bytes = readFileSync(tarballPath);
      const manifest = readPackageManifestFromTarball(tarballPath);
      const name = String(manifest["name"]);
      const version = String(manifest["version"]);
      const attachmentName = tarballFileName(name, version);
      const publishUrl = `${registry.baseUrl}${encodeURIComponent(name)}`;
      if (new URL(publishUrl).hostname !== "127.0.0.1") {
        throw new Error(`mock publish must target 127.0.0.1, got ${publishUrl}`);
      }
      // Simulate `npm publish` by uploading a real npm publish document with
      // base64 `_attachments` to the localhost mock registry.
      const publishBody = {
        _id: name,
        name,
        "dist-tags": { latest: version },
        versions: { [version]: manifest },
        _attachments: {
          [attachmentName]: {
            content_type: "application/octet-stream",
            data: bytes.toString("base64"),
            length: bytes.length,
          },
        },
      };
      const response = await fetch(publishUrl, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(publishBody),
      });
      if (!response.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `mock registry PUT failed with HTTP ${response.status}`,
        };
      }
      return {
        exitCode: 0,
        stdout: `published ${name}@${version}\n`,
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

interface LocalhostFetch {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  seen: string[];
}

function createLocalhostFetch(registry: MockRegistry): LocalhostFetch {
  const realFetch = globalThis.fetch.bind(globalThis);
  const seen: string[] = [];
  const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    expect(url.hostname, `request must stay on localhost: ${input}`).toBe("127.0.0.1");
    expect(url.origin).toBe(new URL(registry.baseUrl).origin);
    seen.push(url.toString());
    return realFetch(input, init);
  };
  return { fetchImpl, seen };
}

async function validatedPackages(
  fixture: Fixture,
  options: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<typeof validateExistingReleaseAssets>>["packages"]> {
  const result = await validateExistingReleaseAssets(fixture.dir, {
    expectedPackageSha256: fixture.allowlist,
    verifyCliPackages: async () => {},
    ...options,
  });
  return result.packages;
}

function orchestratorOptions(
  fixture: Fixture,
  githubClient: GitHubStub,
  registry: MockRegistry,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  runner: ReturnType<typeof createPublishRunner>["runner"],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const assetsRoot = newTempDir("changeimpact-release-assets-");
  return {
    assetsDir: path.join(assetsRoot, "release-assets"),
    env: {},
    runtime: { nodeVersion: "24.24.0", npmVersion: EXPECTED_NPM_VERSION },
    githubClient,
    expectedPackageSha256: fixture.allowlist,
    expectedReleaseAssets: Object.keys(fixture.integrity).sort(),
    expectedAssetIntegrity: fixture.integrity,
    registryUrl: registry.baseUrl,
    fetchImpl,
    processRunner: runner,
    verifyCliPackages: async () => {},
    publishVerificationAttempts: 1,
    publishVerificationDelayMs: 0,
    sleep: async () => {},
    publishWorkflowRunUrl: "https://github.com/Aliahasan399/ChangeImpact/actions/runs/777",
    publishSourceCommit: "a".repeat(40),
    ...extra,
  };
}

function readReleaseYaml(): string {
  return readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
}

interface ParsedJob {
  block: string;
  ifExpression: string | null;
}

function extractJobs(yaml: string): Map<string, ParsedJob> {
  const lines = yaml.split("\n");
  const jobsLine = lines.indexOf("jobs:");
  expect(jobsLine).toBeGreaterThan(-1);
  const jobs = new Map<string, ParsedJob>();
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (current === null) return;
    const block = buffer.join("\n");
    const match = /^ {4}if:\s*(.+)$/mu.exec(block);
    jobs.set(current, { block, ifExpression: match?.[1]?.trim() ?? null });
  };
  for (let index = jobsLine + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (match !== null) {
      flush();
      current = match[1] ?? null;
      buffer = [];
    } else if (current !== null) {
      buffer.push(line);
    }
  }
  flush();
  return jobs;
}

interface ParsedInput {
  required?: string;
  type?: string;
  default?: string;
}

function extractDispatchInputs(yaml: string): Map<string, ParsedInput> {
  const lines = yaml.split("\n");
  const dispatchStart = lines.indexOf("  workflow_dispatch:");
  expect(dispatchStart).toBeGreaterThan(-1);
  const inputs = new Map<string, ParsedInput>();
  let inInputs = false;
  let current: string | null = null;
  for (let index = dispatchStart + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\S/u.test(line)) break;
    if (line === "    inputs:") {
      inInputs = true;
      continue;
    }
    if (!inInputs) continue;
    const inputMatch = /^ {6}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (inputMatch !== null) {
      current = inputMatch[1] ?? null;
      if (current !== null) inputs.set(current, {});
      continue;
    }
    const propMatch = /^ {8}([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (current !== null && propMatch !== null) {
      const key = propMatch[1] ?? "";
      const value = propMatch[2] ?? "";
      const record = inputs.get(current) ?? {};
      if (key === "required") record.required = value;
      if (key === "type") record.type = value;
      if (key === "default") record.default = value;
      inputs.set(current, record);
    }
  }
  return inputs;
}

type ExprToken =
  | { kind: "string"; value: string }
  | { kind: "identifier"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "op"; value: string };

function tokenizeExpression(expression: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  let index = 0;
  while (index < expression.length) {
    const char = expression[index] ?? "";
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    const two = expression.slice(index, index + 2);
    if (["&&", "||", "==", "!="].includes(two)) {
      tokens.push({ kind: "op", value: two });
      index += 2;
      continue;
    }
    if (["!", "(", ")", ","].includes(char)) {
      tokens.push({ kind: "op", value: char });
      index += 1;
      continue;
    }
    if (char === "'") {
      let end = index + 1;
      let text = "";
      while (end < expression.length && expression[end] !== "'") {
        text += expression[end] ?? "";
        end += 1;
      }
      if (expression[end] !== "'") throw new Error("unterminated string in expression");
      tokens.push({ kind: "string", value: text });
      index = end + 1;
      continue;
    }
    let end = index;
    while (end < expression.length && /[A-Za-z0-9_.-]/u.test(expression[end] ?? "")) {
      end += 1;
    }
    if (end === index) throw new Error(`unexpected expression token at ${expression.slice(index)}`);
    const word = expression.slice(index, end);
    if (word === "true" || word === "false") {
      tokens.push({ kind: "boolean", value: word === "true" });
    } else {
      tokens.push({ kind: "identifier", value: word });
    }
    index = end;
  }
  return tokens;
}

function resolveExpressionPath(
  pathExpression: string,
  context: Record<string, unknown>,
): unknown {
  let current: unknown = context;
  for (const key of pathExpression.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function evaluateGitHubExpression(
  expression: string,
  context: Record<string, unknown>,
): boolean {
  const inner = expression
    .replace(/^\$\{\{\s*/u, "")
    .replace(/\s*\}\}$/u, "")
    .trim();
  const tokens = tokenizeExpression(inner);
  let index = 0;
  const peek = (): ExprToken | undefined => tokens[index];
  const take = (): ExprToken => {
    const token = tokens[index];
    if (token === undefined) throw new Error("unexpected end of expression");
    index += 1;
    return token;
  };
  const expectOp = (value: string): void => {
    const token = take();
    if (token.kind !== "op" || token.value !== value) {
      throw new Error(`expected ${value}, got ${JSON.stringify(token)}`);
    }
  };

  const parsePrimary = (): unknown => {
    const token = take();
    if (token.kind === "boolean" || token.kind === "string") return token.value;
    if (token.kind === "op" && token.value === "(") {
      const value = parseOr();
      expectOp(")");
      return value;
    }
    if (token.kind === "identifier") {
      const next = peek();
      if (next?.kind === "op" && next.value === "(") {
        take();
        const args: unknown[] = [];
        if (!(peek()?.kind === "op" && peek()?.value === ")")) {
          args.push(parseOr());
          while (peek()?.kind === "op" && peek()?.value === ",") {
            take();
            args.push(parseOr());
          }
        }
        expectOp(")");
        if (token.value === "startsWith") {
          return String(args[0] ?? "").startsWith(String(args[1] ?? ""));
        }
        if (token.value === "failure" || token.value === "cancelled") {
          return Boolean(context[token.value]);
        }
        throw new Error(`unsupported function in expression: ${token.value}`);
      }
      return resolveExpressionPath(token.value, context);
    }
    throw new Error(`unexpected token in expression: ${JSON.stringify(token)}`);
  };

  const parseUnary = (): unknown => {
    const token = peek();
    if (token?.kind === "op" && token.value === "!") {
      take();
      return !parseUnary();
    }
    return parsePrimary();
  };

  const parseEquality = (): unknown => {
    let left = parseUnary();
    while (peek()?.kind === "op" && (peek()?.value === "==" || peek()?.value === "!=")) {
      const operator = take();
      const right = parseUnary();
      const equal = left === right;
      left = operator.kind === "op" && operator.value === "==" ? equal : !equal;
    }
    return left;
  };

  const parseAnd = (): unknown => {
    let left = parseEquality();
    while (peek()?.kind === "op" && peek()?.value === "&&") {
      take();
      const right = parseEquality();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  };

  function parseOr(): unknown {
    let left = parseAnd();
    while (peek()?.kind === "op" && peek()?.value === "||") {
      take();
      const right = parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  const result = parseOr();
  if (index !== tokens.length) {
    throw new Error(`unexpected trailing expression token: ${JSON.stringify(tokens[index])}`);
  }
  return Boolean(result);
}

function resolveNpmCliJs(): string {
  const candidates: string[] = [];
  const add = (candidate: string): void => {
    if (candidate.length > 0 && !candidates.includes(candidate)) candidates.push(candidate);
  };
  const execDir = path.dirname(process.execPath);
  add(path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"));
  add(path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  add(path.join(execDir, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  if (typeof process.env["npm_execpath"] === "string") add(process.env["npm_execpath"]);
  if (process.platform === "win32") {
    for (const base of [
      process.env["APPDATA"] ?? "",
      process.env["ProgramFiles"] ?? "",
      process.env["ProgramFiles(x86)"] ?? "",
    ]) {
      if (base.length > 0) add(path.join(base, "npm", "node_modules", "npm", "bin", "npm-cli.js"));
      if (base.length > 0) add(path.join(base, "nodejs", "node_modules", "npm", "bin", "npm-cli.js"));
    }
  } else {
    for (const base of [
      "/usr/local/lib/node_modules",
      "/usr/lib/node_modules",
      "/opt/homebrew/lib/node_modules",
    ]) {
      add(path.join(base, "npm", "bin", "npm-cli.js"));
    }
  }
  const pathDirs = (process.env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    add(path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    add(path.resolve(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`could not resolve bundled npm-cli.js from ${process.execPath}`);
}

beforeAll(() => {
  templateDir = mkdtempSync(path.join(os.tmpdir(), "changeimpact-release-template-"));
  createSyntheticFixture(templateDir);
});

afterEach(async () => {
  for (const registry of openRegistries.splice(0)) {
    await registry.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

afterAll(() => {
  rmSync(templateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("publish-existing-release constants", () => {
  it("hardcodes the reviewed immutable identity, 14 asset names, and 10 package allowlist", () => {
    expect(EXPECTED_REPOSITORY).toBe("Aliahasan399/ChangeImpact");
    expect(EXPECTED_RELEASE_ID).toBe(485891791);
    expect(EXPECTED_RELEASE_TAG).toBe("v1.0.0");
    expect(EXPECTED_RELEASE_COMMIT).toBe("69b2e819505f5548ea9dbdade2b634e4e17137f3");
    expect(EXPECTED_TAG_OBJECT_SHA).toBe("49ab509f033279fd8133bb29c768a5c87affc45f");
    expect(ORIGINAL_BUILD_RUN_ID).toBe("49985528305");
    expect(EXPECTED_PLACEHOLDER_VERSION).toBe("0.0.0-stage");
    expect(EXPECTED_NPM_VERSION).toBe("11.21.3");
    expect(EXPECTED_NODE_MAJOR).toBe(24);
    expect(PUBLIC_REGISTRY_URL).toBe("https://registry.npmjs.org/");
    expect(PUBLISH_ORDER).toEqual([
      "@changeimpact/core",
      "@changeimpact/repo-intel",
      "@changeimpact/analyzer-ts",
      "@changeimpact/git-intel",
      "@changeimpact/report",
      "@changeimpact/engine",
      "@changeimpact/ai",
      "@changeimpact/server-store",
      "@changeimpact/postgres-store",
      "@changeimpact/cli",
    ]);
    expect(EXPECTED_RELEASE_ASSETS).toEqual([
      "changeimpact-ai-1.0.0.tgz",
      "changeimpact-analyzer-ts-1.0.0.tgz",
      "changeimpact-cli-1.0.0.cdx.json",
      "changeimpact-cli-1.0.0.tgz",
      "changeimpact-core-1.0.0.tgz",
      "changeimpact-engine-1.0.0.tgz",
      "changeimpact-git-intel-1.0.0.tgz",
      "changeimpact-postgres-store-1.0.0.tgz",
      "changeimpact-repo-intel-1.0.0.tgz",
      "changeimpact-report-1.0.0.tgz",
      "changeimpact-server-store-1.0.0.tgz",
      "cli-packages-manifest.json",
      "license-report.json",
      "SHA256SUMS",
    ]);
    expect(EXPECTED_PACKAGE_SHA256).toEqual({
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
    });
    expect(EXPECTED_PACKAGE_BYTES).toEqual({
      "@changeimpact/core": 17060,
      "@changeimpact/repo-intel": 8141,
      "@changeimpact/analyzer-ts": 17076,
      "@changeimpact/git-intel": 50454,
      "@changeimpact/report": 20258,
      "@changeimpact/engine": 36688,
      "@changeimpact/ai": 36085,
      "@changeimpact/server-store": 23685,
      "@changeimpact/postgres-store": 132651,
      "@changeimpact/cli": 28756,
    });
    expect(EXPECTED_RELEASE_ASSET_INTEGRITY["SHA256SUMS"]).toEqual({
      bytes: 1254,
      sha256: "d7a434468e9f7437efeff7628ded7f2fbfb915ca3e503e43d881e7903192de18",
    });
    expect(EXPECTED_RELEASE_ASSET_INTEGRITY["changeimpact-cli-1.0.0.cdx.json"]).toEqual({
      bytes: 29797,
      sha256: "6764f341518c12cc0ac654997979c354a03246a7e42100a435891e6ac0fbdd93",
    });
    expect(EXPECTED_RELEASE_ASSET_INTEGRITY["cli-packages-manifest.json"]).toEqual({
      bytes: 2451,
      sha256: "485117deefd05fe58cba597271b5d2d145c76ca33a3eb08ae9a8723fc263b98e",
    });
    expect(EXPECTED_RELEASE_ASSET_INTEGRITY["license-report.json"]).toEqual({
      bytes: 24249,
      sha256: "d1103800508125881c78d906b9d115a6e63dd9e20ce1a1bebbd38ae966976907",
    });
  });
});

describe("existing v1.0.0 release asset validation", () => {
  it("1. valid synthetic fixture passes full validation using the real existing verifier", async () => {
    const fixture = freshFixture();
    const result = await validateExistingReleaseAssets(fixture.dir, {
      expectedPackageSha256: fixture.allowlist,
    });
    expect(result.packages.map((item: { name: string }) => item.name)).toEqual(PUBLISH_ORDER);
    expect(result.checksums.size).toBe(13);
    expect(result.manifest.packages).toHaveLength(10);
  }, 60_000);

  it("2. missing asset fails", async () => {
    const fixture = freshFixture();
    unlinkSync(path.join(fixture.dir, "license-report.json"));
    await expect(validatedPackages(fixture)).rejects.toThrow(/missing local release assets/u);
  });

  it("3. extra asset fails", async () => {
    const fixture = freshFixture();
    writeFileSync(path.join(fixture.dir, "unexpected-extra.txt"), "extra\n", "utf8");
    await expect(validatedPackages(fixture)).rejects.toThrow(/unexpected local release assets/u);
  });

  it("4. incorrect release id or tag fails via the GitHub client stub", async () => {
    const fixture = freshFixture();
    await expect(
      verifyReleaseIdentity(createGitHubStub(fixture, { release: { id: 1 } })),
    ).rejects.toThrow(/release id mismatch/u);
    await expect(
      verifyReleaseIdentity(createGitHubStub(fixture, { release: { tag_name: "v1.0.1" } })),
    ).rejects.toThrow(/release tag mismatch/u);
    await expect(
      verifyReleaseIdentity(createGitHubStub(fixture, { release: { draft: true } })),
    ).rejects.toThrow(/must not be a draft/u);
  });

  it("5. incorrect source commit (or unannotated tag) fails", async () => {
    const fixture = freshFixture();
    await expect(
      verifyReleaseIdentity(
        createGitHubStub(fixture, {
          tagObject: {
            tag: EXPECTED_RELEASE_TAG,
            object: { type: "commit", sha: "0".repeat(40) },
          },
        }),
      ),
    ).rejects.toThrow(/release source commit mismatch/u);
    await expect(
      verifyReleaseIdentity(
        createGitHubStub(fixture, {
          tagRef: {
            ref: `refs/tags/${EXPECTED_RELEASE_TAG}`,
            object: { type: "commit", sha: EXPECTED_RELEASE_COMMIT },
          },
        }),
      ),
    ).rejects.toThrow(/annotated tag object/u);
  });

  it("6. incorrect SHA256SUMS fails", async () => {
    const fixture = freshFixture();
    const checksumPath = path.join(fixture.dir, "SHA256SUMS");
    const lines = readFileSync(checksumPath, "utf8").split("\n");
    lines[0] = `${"0".repeat(64)}  ${lines[0]?.slice(66) ?? ""}`;
    writeFileSync(checksumPath, lines.join("\n"), "utf8");
    await expect(validatedPackages(fixture)).rejects.toThrow(/checksum mismatch/u);
  });

  it("7. hardcoded package SHA-256 allowlist mismatch fails", async () => {
    const fixture = freshFixture();
    const tamperedAllowlist = {
      ...fixture.allowlist,
      "@changeimpact/report": "0".repeat(64),
    };
    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedPackageSha256: tamperedAllowlist,
        verifyCliPackages: async () => {},
      }),
    ).rejects.toThrow(/hardcoded allowlist/u);
    await expect(
      validateExistingReleaseAssets(fixture.dir, {
        expectedPackageSha256: EXPECTED_PACKAGE_SHA256,
        verifyCliPackages: async () => {},
      }),
    ).rejects.toThrow(/hardcoded allowlist/u);
  });

  it("8. wrong internal package name or version fails even with refreshed outer metadata", async () => {
    const reportEntry = CLOSURE.find((entry) => entry.name === "@changeimpact/report");
    if (reportEntry === undefined) throw new Error("fixture closure missing report package");
    const fileName = tarballFileName(reportEntry.name);
    for (const overrides of [
      { name: "@changeimpact/not-report" },
      { version: "9.9.9" },
    ]) {
      const fixture = freshFixture();
      writeFileSync(
        path.join(fixture.dir, fileName),
        buildPackageTarball(reportEntry, overrides),
      );
      const rebuilt = rebuildDerivedFixtureFiles(fixture.dir);
      await expect(
        validateExistingReleaseAssets(fixture.dir, {
          expectedPackageSha256: rebuilt.allowlist,
          verifyCliPackages: async () => {},
        }),
      ).rejects.toThrow(/internal package (name|version)/u);
    }
  });

  it("also rejects workspace dependencies, unpinned closure dependencies, and wrong dependency order", async () => {
    const reportEntry = CLOSURE.find((entry) => entry.name === "@changeimpact/report");
    if (reportEntry === undefined) throw new Error("fixture closure missing report package");
    const fileName = tarballFileName(reportEntry.name);
    const baseManifest = buildPackageManifest(reportEntry) as Record<string, unknown>;
    const files: TarInputEntry[] = [
      { name: "package/LICENSE", data: "MIT License\n\nCopyright (c) fixture\n" },
      { name: "package/dist/index.js", data: "export const fixture = true;\n" },
      { name: "package/dist/index.d.ts", data: "export declare const fixture: boolean;\n" },
    ];
    for (const [label, dependencies] of [
      ["workspace", { "@changeimpact/core": "workspace:*" }],
      ["unpinned", { "@changeimpact/core": "^1.0.0" }],
      ["order", { "@changeimpact/engine": "1.0.0" }],
    ] as const) {
      const fixture = freshFixture();
      writeFileSync(
        path.join(fixture.dir, fileName),
        buildTarballForManifest({ ...baseManifest, dependencies }, files),
      );
      const rebuilt = rebuildDerivedFixtureFiles(fixture.dir);
      await expect(
        validateExistingReleaseAssets(fixture.dir, {
          expectedPackageSha256: rebuilt.allowlist,
          verifyCliPackages: async () => {},
        }),
        label,
      ).rejects.toThrow(/workspace protocol|must be pinned|dependency order/u);
    }
  });

  it("validates remote release inventory before writing and rejects duplicates, missing, extra, or mismatched API digests", async () => {
    const fixture = freshFixture();
    const baseStub = createGitHubStub(fixture);
    const baseAssets = baseStub.release["assets"] as Array<Record<string, unknown>>;
    const outputDir = path.join(newTempDir("changeimpact-download-"), "assets");

    const extraStub = createGitHubStub(fixture, {
      assets: [...baseAssets, { name: "unexpected.tgz", url: "https://api.github.com/x", size: 1 }],
    });
    await expect(
      downloadReleaseAssets({
        githubClient: extraStub,
        assetsDir: outputDir,
        release: extraStub.release,
        expectedAssetIntegrity: fixture.integrity,
      }),
    ).rejects.toThrow(/unexpected release assets/u);
    expect(existsSync(outputDir)).toBe(false);

    const missingStub = createGitHubStub(fixture, { assets: baseAssets.slice(1) });
    await expect(
      downloadReleaseAssets({
        githubClient: missingStub,
        assetsDir: outputDir,
        release: missingStub.release,
        expectedAssetIntegrity: fixture.integrity,
      }),
    ).rejects.toThrow(/missing release assets/u);
    expect(existsSync(outputDir)).toBe(false);

    const duplicateStub = createGitHubStub(fixture, {
      assets: [...baseAssets.slice(0, 13), baseAssets[0]],
    });
    await expect(
      downloadReleaseAssets({
        githubClient: duplicateStub,
        assetsDir: outputDir,
        release: duplicateStub.release,
        expectedAssetIntegrity: fixture.integrity,
      }),
    ).rejects.toThrow(/duplicate release assets/u);
    expect(existsSync(outputDir)).toBe(false);

    const badDigestStub = createGitHubStub(fixture, {
      assets: baseAssets.map((asset, index) =>
        index === 0 ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : asset,
      ),
    });
    await expect(
      downloadReleaseAssets({
        githubClient: badDigestStub,
        assetsDir: outputDir,
        release: badDigestStub.release,
        expectedAssetIntegrity: fixture.integrity,
      }),
    ).rejects.toThrow(/API digest mismatch/u);
    expect(existsSync(outputDir)).toBe(false);

    const nonEmptyDir = newTempDir("changeimpact-nonempty-");
    writeFileSync(path.join(nonEmptyDir, "keep.txt"), "do not clobber\n", "utf8");
    await expect(
      downloadReleaseAssets({
        githubClient: baseStub,
        assetsDir: nonEmptyDir,
        release: baseStub.release,
        expectedAssetIntegrity: fixture.integrity,
      }),
    ).rejects.toThrow(/non-empty assets directory/u);
    expect(existsSync(path.join(nonEmptyDir, "keep.txt"))).toBe(true);
  });
});

describe("registry preflight, publication, provenance, and recovery", () => {
  it("9. placeholders only / no 1.0.0 produces a complete 10-package publish plan", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const { fetchImpl } = createLocalhostFetch(registry);
    const packages = await validatedPackages(fixture);
    const plan = await planRegistryPublications({
      packages,
      registryUrl: registry.baseUrl,
      fetchImpl,
    });
    expect(plan).toHaveLength(10);
    expect(plan.map((item: { name: string }) => item.name)).toEqual(PUBLISH_ORDER);
    expect(plan.every((item: { action: string }) => item.action === "publish")).toBe(true);
    expect(registry.uploads).toHaveLength(0);
  });

  it("10. existing 1.0.0 versions matching all hashes with latest=1.0.0 skip everything with zero publishes", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPublished(registry, fixture);
    const { fetchImpl, seen } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    const result = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner, { env: {} }),
    );
    expect(result.plan).toHaveLength(10);
    expect(result.plan.every((item: { action: string }) => item.action === "skip")).toBe(true);
    expect(result.results.every((item: { status: string }) => item.status === "skipped")).toBe(true);
    expect(calls).toHaveLength(0);
    expect(registry.uploads).toHaveLength(0);
    expect(seen.length).toBeGreaterThanOrEqual(20); // 10 packuments + 10 verified tarballs
  });

  it("11. existing 1.0.0 with different integrity at the last package aborts before publishing any package", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const cliEntry = CLOSURE.find((entry) => entry.name === "@changeimpact/cli");
    if (cliEntry === undefined) throw new Error("fixture missing CLI package");
    const cliBytes = readFileSync(path.join(fixture.dir, tarballFileName(cliEntry.name)));
    registry.setPublishedFromBytes(cliEntry.name, cliBytes, {
      integrityOverride: `sha512-${Buffer.alloc(64, 7).toString("base64")}`,
    });
    const { fetchImpl, seen } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    await expect(
      publishExistingRelease(
        orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner),
      ),
    ).rejects.toThrow(/dist\.integrity/u);
    expect(calls).toHaveLength(0);
    expect(registry.uploads).toHaveLength(0);
    expect(seen.some((url) => url.includes("changeimpact%2fcore"))).toBe(true);
    expect(seen.some((url) => url.includes("changeimpact%2fcli"))).toBe(true);
  });

  it("12. unexpected newer published version aborts with zero uploads", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    registry.setUnexpectedVersion("@changeimpact/core", "1.0.1");
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    await expect(
      publishExistingRelease(
        orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner),
      ),
    ).rejects.toThrow(/unexpected published version/u);
    expect(calls).toHaveLength(0);
    expect(registry.uploads).toHaveLength(0);
  });

  it("13. conflicting latest dist-tag (1.0.0 exists but latest=0.0.0-stage) aborts with zero uploads", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const coreEntry = CLOSURE.find((entry) => entry.name === "@changeimpact/core");
    if (coreEntry === undefined) throw new Error("fixture missing core package");
    registry.setPublishedFromBytes(
      coreEntry.name,
      readFileSync(path.join(fixture.dir, tarballFileName(coreEntry.name))),
      { latest: EXPECTED_PLACEHOLDER_VERSION },
    );
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    await expect(
      publishExistingRelease(
        orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner),
      ),
    ).rejects.toThrow(/requires latest dist-tag 1\.0\.0/u);
    expect(calls).toHaveLength(0);
    expect(registry.uploads).toHaveLength(0);
  });

  it("14. first publish succeeds and post-publication verification passes with provenance attested", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    const result = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner),
    );
    expect(calls).toHaveLength(10);
    expect(registry.uploads).toHaveLength(10);
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER);
    const first = result.results[0];
    expect(first.name).toBe("@changeimpact/core");
    expect(first.status).toBe("published");
    expect(first.verified).toBe(true);
    expect(first.attestationUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/-\/npm\/v1\/attestations\//u);
    expect(first.provenancePredicate).toBe("https://slsa.dev/provenance/v1");
    for (const call of calls) {
      const tarballPath = call.args[1] ?? "";
      expect(call.command).toBe("npm");
      expect(call.args).toEqual([
        "publish",
        tarballPath,
        "--access",
        "public",
        "--tag",
        "latest",
      ]);
      expect(call.cwd).toBe(result.assetsDir);
      expect(call.shell).toBe(false);
      expect(call.env).not.toHaveProperty("NODE_AUTH_TOKEN");
      expect(call.env).not.toHaveProperty("NPM_TOKEN");
      expect(call.env).not.toHaveProperty("GH_TOKEN");
      expect(call.env).not.toHaveProperty("GITHUB_TOKEN");
    }
  });

  it("15. mid-sequence failure leaves earlier packages published and throws", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry, { failOnCall: 4 });
    await expect(
      publishExistingRelease(
        orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner),
      ),
    ).rejects.toThrow(/npm publish failed for @changeimpact\/git-intel/u);
    expect(calls).toHaveLength(4);
    expect(registry.uploads.map((upload) => upload.name)).toEqual(PUBLISH_ORDER.slice(0, 3));
    for (const name of PUBLISH_ORDER.slice(0, 3)) {
      expect(registry.packages.get(name)?.versions[RELEASE_VERSION]).toBeDefined();
    }
    expect(registry.packages.get("@changeimpact/git-intel")?.versions[RELEASE_VERSION]).toBeUndefined();
  });

  it("16. rerun skips matching existing versions, publishes remaining, and is idempotent afterwards", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);

    const firstAttempt = createPublishRunner(registry, { failOnCall: 4 });
    await expect(
      publishExistingRelease(
        orchestratorOptions(fixture, githubClient, registry, fetchImpl, firstAttempt.runner),
      ),
    ).rejects.toThrow(/npm publish failed/u);
    expect(firstAttempt.calls).toHaveLength(4);
    expect(registry.uploads).toHaveLength(3);

    const rerun = createPublishRunner(registry);
    const secondResult = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, fetchImpl, rerun.runner),
    );
    expect(secondResult.plan.slice(0, 3).every((item: { action: string }) => item.action === "skip")).toBe(true);
    expect(secondResult.plan.slice(3).every((item: { action: string }) => item.action === "publish")).toBe(true);
    expect(rerun.calls).toHaveLength(7);
    expect(rerun.calls.map((call) => readPackageManifestFromTarball(call.args[1] ?? "")["name"])).toEqual(
      PUBLISH_ORDER.slice(3),
    );
    expect(registry.uploads).toHaveLength(10);

    const idempotentRun = createPublishRunner(registry);
    const thirdResult = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, fetchImpl, idempotentRun.runner),
    );
    expect(thirdResult.plan.every((item: { action: string }) => item.action === "skip")).toBe(true);
    expect(thirdResult.results.every((item: { status: string }) => item.status === "skipped")).toBe(true);
    expect(idempotentRun.calls).toHaveLength(0);
    expect(registry.uploads).toHaveLength(10);
  });

  it("17. local mock publication works with env={} and fails closed when forbidden token env vars are present", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const { fetchImpl } = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    const result = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, fetchImpl, runner, {
        env: {},
      }),
    );
    expect(result.runtime.npmVersion).toBe(EXPECTED_NPM_VERSION);
    expect(calls).toHaveLength(10);
    expect(calls.every((call) => Object.keys(call.env).length === 0)).toBe(true);

    for (const forbidden of ["NODE_AUTH_TOKEN", "NPM_TOKEN"]) {
      const registry2 = await startRegistry();
      setAllPlaceholders(registry2);
      const local2 = createLocalhostFetch(registry2);
      const attempt = createPublishRunner(registry2);
      await expect(
        publishExistingRelease(
          orchestratorOptions(fixture, githubClient, registry2, local2.fetchImpl, attempt.runner, {
            env: { [forbidden]: "must-not-be-used" },
          }),
        ),
      ).rejects.toThrow(/forbidden environment variable/u);
      expect(attempt.calls).toHaveLength(0);
      expect(registry2.uploads).toHaveLength(0);
    }
  });

  it("18. fetch wrapper sees only 127.0.0.1 requests across preflight, publish, and verification", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const local = createLocalhostFetch(registry);
    const githubClient = createGitHubStub(fixture);
    const { runner, calls } = createPublishRunner(registry);
    const result = await publishExistingRelease(
      orchestratorOptions(fixture, githubClient, registry, local.fetchImpl, runner),
    );
    expect(result.results.every((item: { status: string }) => item.status === "published")).toBe(true);
    expect(calls).toHaveLength(10);
    expect(local.seen.length).toBeGreaterThanOrEqual(30); // preflight + post-publish + tarballs
    expect(local.seen.every((url) => new URL(url).hostname === "127.0.0.1")).toBe(true);
  });

  it("rejects missing npm provenance metadata after publication and checks runtime versions", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    const entry = CLOSURE[0];
    if (entry === undefined) throw new Error("closure is empty");
    const bytes = readFileSync(path.join(fixture.dir, tarballFileName(entry.name)));
    registry.setPlaceholder(entry.name);
    registry.setPublishedFromBytes(entry.name, bytes, { attestations: null });
    const { fetchImpl } = createLocalhostFetch(registry);
    await expect(
      verifyPublishedPackage({
        packageName: entry.name,
        expectedBytes: bytes.length,
        expectedSha256: sha256Hex(bytes),
        expectedIntegrity: sha512Sri(bytes),
        expectedShasum: sha1Hex(bytes),
        registryUrl: registry.baseUrl,
        fetchImpl,
        attempts: 1,
        delayMs: 0,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/missing dist\.attestations/u);

    await expect(
      verifyRuntime({ nodeVersion: "26.5.0", npmVersion: EXPECTED_NPM_VERSION }),
    ).rejects.toThrow(/Node major/u);
    await expect(
      verifyRuntime({ nodeVersion: "24.24.0", npmVersion: "11.21.2" }),
    ).rejects.toThrow(/npm version/u);
    const runtimeCalls: Array<{ command: string; args: string[]; shell: unknown }> = [];
    const runtime = await verifyRuntime({
      nodeVersion: "24.24.0",
      processRunner: async (command: string, args: string[], opts: Record<string, unknown>) => {
        runtimeCalls.push({ command, args, shell: opts["shell"] });
        return { exitCode: 0, stdout: `${EXPECTED_NPM_VERSION}\n`, stderr: "" };
      },
    });
    expect(runtime).toEqual({
      nodeVersion: "24.24.0",
      nodeMajor: 24,
      npmVersion: EXPECTED_NPM_VERSION,
    });
    expect(runtimeCalls).toEqual([{ command: "npm", args: ["--version"], shell: false }]);
  });

  it("rejects a registry tarball URL outside the configured registry origin", async () => {
    const fixture = freshFixture();
    const registry = await startRegistry();
    setAllPlaceholders(registry);
    const coreEntry = CLOSURE[0];
    if (coreEntry === undefined) throw new Error("closure is empty");
    registry.setPublishedFromBytes(
      coreEntry.name,
      readFileSync(path.join(fixture.dir, tarballFileName(coreEntry.name))),
      { tarballUrlOverride: "https://registry.npmjs.org/@changeimpact/core/-/core-1.0.0.tgz" },
    );
    const { fetchImpl, seen } = createLocalhostFetch(registry);
    const packages = await validatedPackages(fixture);
    await expect(
      planRegistryPublications({ packages, registryUrl: registry.baseUrl, fetchImpl }),
    ).rejects.toThrow(/configured registry origin/u);
    expect(seen.every((url) => new URL(url).hostname === "127.0.0.1")).toBe(true);
  });
});

describe("provenance summary, CLI gates, and workflow semantics", () => {
  it("summary includes immutable identity, package digests, npm provenance links, exact statement, and verification commands", async () => {
    const fixture = freshFixture();
    const rows = PUBLISH_ORDER.map((name) => ({
      name,
      action: "publish",
      status: "published",
      sha256: fixture.allowlist[name],
      attestationUrl: `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(`${name}@1.0.0`)}`,
    }));
    const summary = generateProvenanceSummary({
      runtime: { nodeVersion: "24.24.0", npmVersion: EXPECTED_NPM_VERSION },
      publishWorkflowRunUrl:
        "https://github.com/Aliahasan399/ChangeImpact/actions/runs/777777",
      publishSourceCommit: "a".repeat(40),
      results: rows,
    });
    expect(summary).toContain(PROVENANCE_DISTINCTION_STATEMENT);
    expect(summary).toContain(
      "npm provenance identifies this publication workflow execution. The original build origin is established by the GitHub artifact attestation for release v1.0.0. Consumers should verify both attestations and connect them using the package tarball digest.",
    );
    expect(summary).toContain("485891791");
    expect(summary).toContain("v1.0.0");
    expect(summary).toContain(EXPECTED_TAG_OBJECT_SHA);
    expect(summary).toContain(EXPECTED_RELEASE_COMMIT);
    expect(summary).toContain("49985528305");
    expect(summary).toContain("https://github.com/Aliahasan399/ChangeImpact/actions/runs/777777");
    expect(summary).toContain("a".repeat(40));
    for (const name of PUBLISH_ORDER) {
      expect(summary).toContain(fixture.allowlist[name]);
      expect(summary).toContain(encodeURIComponent(`${name}@1.0.0`));
    }
    expect(summary).toContain("npm audit signatures");
    expect(summary).toContain("gh attestation verify");
    expect(summary).toContain("Original build provenance");
    expect(summary).toContain("npm publication provenance");
    expect(summary).toContain("not the original tag build");
    expect(summary).toContain("establish");
  });

  it("CLI environment guard accepts only the complete manual main-v1.0.0 gate and parses --assets-dir", () => {
    const validEnv: Record<string, string> = {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: EXPECTED_REPOSITORY,
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
      REQUESTED_RELEASE_TAG: "v1.0.0",
      CONFIRM_RELEASE: "v1.0.0",
      GH_TOKEN: "fixture-token",
    };
    expect(validateCliEnvironment(validEnv)).toMatchObject({
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: EXPECTED_REPOSITORY,
      NPM_TRUSTED_PUBLISHING_ENABLED: "true",
      REQUESTED_RELEASE_TAG: "v1.0.0",
      CONFIRM_RELEASE: "v1.0.0",
    });
    for (const key of [
      "GITHUB_ACTIONS",
      "GITHUB_EVENT_NAME",
      "GITHUB_REF",
      "GITHUB_REPOSITORY",
      "NPM_TRUSTED_PUBLISHING_ENABLED",
      "REQUESTED_RELEASE_TAG",
      "CONFIRM_RELEASE",
    ]) {
      const mutated = { ...validEnv };
      delete mutated[key];
      expect(() => validateCliEnvironment(mutated), `missing ${key}`).toThrow(new RegExp(key));
    }
    expect(() =>
      validateCliEnvironment({ ...validEnv, CONFIRM_RELEASE: "v1.0.1" }),
    ).toThrow(/CONFIRM_RELEASE/u);
    expect(() =>
      validateCliEnvironment({ ...validEnv, NODE_AUTH_TOKEN: "forbidden" }),
    ).toThrow(/forbidden environment variable/u);
    expect(parseCliArgs(["--assets-dir", "some/temp/dir"])).toEqual({
      assetsDir: path.resolve("some/temp/dir"),
    });
    expect(parseCliArgs(["--assets-dir=other/dir"])).toEqual({
      assetsDir: path.resolve("other/dir"),
    });
    expect(() => parseCliArgs([])).toThrow(/--assets-dir/u);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/unknown CLI argument/u);
  });

  it("workflow inputs, conditions, permissions, steps, and truth tables match the exact gate requirements", () => {
    const yaml = readReleaseYaml();
    const inputs = extractDispatchInputs(yaml);
    expect(inputs.get("tag")).toMatchObject({
      required: "true",
      type: "string",
      default: '"v1.0.0"',
    });
    expect(inputs.get("publish_existing_release")).toMatchObject({
      required: "true",
      type: "boolean",
      default: "false",
    });
    expect(inputs.get("confirm_release")).toMatchObject({
      required: "false",
      type: "string",
      default: '""',
    });

    const jobs = extractJobs(yaml);
    expect([...jobs.keys()]).toEqual([
      "build-release",
      "publish",
      "github-release",
      "publish-existing-release",
    ]);
    const buildJob = jobs.get("build-release");
    const publishJob = jobs.get("publish");
    const releaseJob = jobs.get("github-release");
    const newJob = jobs.get("publish-existing-release");
    if (
      buildJob === undefined ||
      publishJob === undefined ||
      releaseJob === undefined ||
      newJob === undefined
    ) {
      throw new Error("release.yml is missing an expected job");
    }

    expect(buildJob.ifExpression).toBe(
      "${{ !(github.event_name == 'workflow_dispatch' && inputs.publish_existing_release == true) }}",
    );
    expect(publishJob.ifExpression).toBe(
      "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/') }}",
    );
    expect(releaseJob.ifExpression).toBe(
      "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/') && !failure() && !cancelled() && needs.build-release.result == 'success' && needs.publish.result == 'success' }}",
    );
    expect(newJob.ifExpression).toBe(
      "${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.publish_existing_release == true && inputs.tag == 'v1.0.0' && inputs.confirm_release == 'v1.0.0' && vars.NPM_TRUSTED_PUBLISHING_ENABLED == 'true' }}",
    );
    expect(publishJob.block).toContain("github.event_name == 'push'");
    expect(releaseJob.block).toContain("github.event_name == 'push'");

    // New-job truth table: all six gates must hold (all 64 combinations).
    const gatePairs: Array<{ good: unknown; bad: unknown }> = [
      { good: "workflow_dispatch", bad: "push" },
      { good: "refs/heads/main", bad: "refs/heads/feature" },
      { good: true, bad: false },
      { good: "v1.0.0", bad: "v1.0.1" },
      { good: "v1.0.0", bad: "" },
      { good: "true", bad: "false" },
    ];
    for (let mask = 0; mask < 64; mask += 1) {
      const selected = gatePairs.map((pair, index) =>
        (mask & (1 << index)) === 0 ? pair.bad : pair.good,
      );
      const context = {
        github: { event_name: selected[0], ref: selected[1] },
        inputs: {
          publish_existing_release: selected[2],
          tag: selected[3],
          confirm_release: selected[4],
        },
        vars: { NPM_TRUSTED_PUBLISHING_ENABLED: selected[5] },
      };
      expect(
        evaluateGitHubExpression(newJob.ifExpression, context),
        `new-job mask ${mask}`,
      ).toBe(mask === 63);
    }
    const missingVarContext = {
      github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
      inputs: { publish_existing_release: true, tag: "v1.0.0", confirm_release: "v1.0.0" },
      vars: {},
    };
    expect(evaluateGitHubExpression(newJob.ifExpression, missingVarContext)).toBe(false);
    expect(
      evaluateGitHubExpression(newJob.ifExpression, {
        ...missingVarContext,
        vars: { NPM_TRUSTED_PUBLISHING_ENABLED: "false" },
      }),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(newJob.ifExpression, {
        ...missingVarContext,
        github: { event_name: "push", ref: "refs/heads/main" },
        vars: { NPM_TRUSTED_PUBLISHING_ENABLED: "true" },
      }),
    ).toBe(false);

    // build-release runs on push tags and manual build-only (boolean false),
    // and is skipped only for workflow_dispatch with boolean true.
    expect(
      evaluateGitHubExpression(buildJob.ifExpression, {
        github: { event_name: "push", ref: "refs/tags/v1.2.3" },
        inputs: {},
      }),
    ).toBe(true);
    expect(
      evaluateGitHubExpression(buildJob.ifExpression, {
        github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
        inputs: { publish_existing_release: false },
      }),
    ).toBe(true);
    expect(
      evaluateGitHubExpression(buildJob.ifExpression, {
        github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
        inputs: { publish_existing_release: true },
      }),
    ).toBe(false);
    expect(
      evaluateGitHubExpression(buildJob.ifExpression, {
        github: { event_name: "push", ref: "refs/tags/v1.2.3" },
        inputs: { publish_existing_release: true },
      }),
    ).toBe(true);

    expect(newJob.block).toContain("runs-on: ubuntu-latest");
    expect(newJob.block).toContain("timeout-minutes: 20");
    expect(newJob.block).toContain("group: npm-publish-existing-v1.0.0");
    expect(newJob.block).toContain("cancel-in-progress: false");
    expect(newJob.block).toMatch(
      /permissions:\n {6}contents: read\n {6}id-token: write\n {4}steps:/u,
    );
    expect(newJob.block).not.toContain("attestations: write");
    expect(newJob.block).not.toContain("contents: write");
    expect(newJob.block).not.toContain("actions: write");
    expect(newJob.block).toContain(
      "uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    );
    expect(newJob.block).toContain("persist-credentials: false");
    expect(newJob.block).toContain(
      "uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4",
    );
    expect(newJob.block).toContain("node-version: 24.24.0");
    expect(newJob.block).toContain("node --version");
    expect(newJob.block).toContain("npm --version");
    expect(newJob.block).toContain(
      'node scripts/release/publish-existing-release.mjs --assets-dir "$RUNNER_TEMP/changeimpact-v1.0.0-release-assets"',
    );
    for (const envLine of [
      "GH_TOKEN: ${{ github.token }}",
      "NPM_TRUSTED_PUBLISHING_ENABLED: ${{ vars.NPM_TRUSTED_PUBLISHING_ENABLED }}",
      "REQUESTED_RELEASE_TAG: ${{ inputs.tag }}",
      "CONFIRM_RELEASE: ${{ inputs.confirm_release }}",
      "PUBLISH_WORKFLOW_RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
      "PUBLISH_SOURCE_COMMIT: ${{ github.sha }}",
    ]) {
      expect(newJob.block).toContain(envLine);
    }
    expect(newJob.block).not.toMatch(/pnpm|build-release|upload-artifact|download-artifact/u);
    expect(newJob.block).not.toContain("gh release");
    expect(newJob.block).not.toContain("--clobber");
    expect(newJob.block).not.toContain("--force");
    expect(yaml).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/u);
    expect(yaml).not.toContain("contents: write\n      id-token: write");
  });
});

interface AsyncProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runProcessAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<AsyncProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => reject(error));
    child.on("close", (code, signal) => {
      resolve({
        status: code,
        stdout,
        stderr:
          signal === null ? stderr : `${stderr}\nprocess terminated by signal ${signal}`,
      });
    });
  });
}

describe("real npm CLI publish integration against localhost-only registry", () => {
  it("npm publish uploads the synthetic tarball bytes unchanged (same SHA-256, name, and version)", () => {
    const npmCliJs = resolveNpmCliJs();
    const registry = new MockRegistry();
    return (async () => {
      await registry.start();
      const workDir = newTempDir("changeimpact-npm-cli-");
      const publishDir = path.join(workDir, "package");
      mkdirSync(publishDir, { recursive: true });
      const packageJson = {
        name: "@changeimpact/fixture-cli-publish",
        version: "1.0.0",
        description: "Synthetic fixture proving npm publish preserves tarball bytes",
        license: "MIT",
        main: "index.js",
        files: ["index.js", "README.md", "LICENSE"],
        repository: {
          type: "git",
          url: "git+https://github.com/Aliahasan399/ChangeImpact.git",
          directory: "apps/cli",
        },
      };
      const tarballBytes = buildTarballForManifest(packageJson, [
        { name: "package/LICENSE", data: "MIT License\n\nCopyright (c) fixture\n" },
        { name: "package/README.md", data: "# fixture\n" },
        { name: "package/index.js", data: "module.exports = true;\n" },
      ]);
      const originalSha256 = sha256Hex(tarballBytes);
      const tarballPath = path.join(workDir, "changeimpact-fixture-cli-publish-1.0.0.tgz");
      writeFileSync(tarballPath, tarballBytes);
      const userConfig = path.join(workDir, "npmrc");
      writeFileSync(
        userConfig,
        [
          `registry=${registry.baseUrl}`,
          `//127.0.0.1:${registry.port}/:_authToken=dummy-local-token`,
          "audit=false",
          "fund=false",
          "update-notifier=false",
          "provenance=false",
          "",
        ].join("\n"),
        "utf8",
      );
      const cacheDir = path.join(workDir, "npm-cache");
      mkdirSync(cacheDir, { recursive: true });
      const cleanEnv: Record<string, string> = {};
      const keepEnvNames = new Set([
        "PATH",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "TEMP",
        "TMP",
        "APPDATA",
        "LOCALAPPDATA",
      ]);
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && keepEnvNames.has(key.toUpperCase())) cleanEnv[key] = value;
      }
      for (const forbidden of ["NODE_AUTH_TOKEN", "NPM_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
        delete cleanEnv[forbidden];
      }
      cleanEnv["npm_config_userconfig"] = userConfig;
      cleanEnv["npm_config_cache"] = cacheDir;
      cleanEnv["npm_config_audit"] = "false";
      cleanEnv["npm_config_fund"] = "false";
      cleanEnv["npm_config_update_notifier"] = "false";
      cleanEnv["npm_config_provenance"] = "false";

      const result = await runProcessAsync(
        process.execPath,
        [
          npmCliJs,
          "publish",
          tarballPath,
          "--registry",
          registry.baseUrl,
          "--userconfig",
          userConfig,
          "--provenance=false",
          "--access",
          "public",
          "--tag",
          "latest",
        ],
        {
          cwd: publishDir,
          env: cleanEnv,
          timeoutMs: 60_000,
        },
      );
      expect(
        result.status,
        `npm publish failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ).toBe(0);
      expect(registry.uploads).toHaveLength(1);
      const upload = registry.uploads[0];
      if (upload === undefined) throw new Error("mock registry captured no upload");
      expect(upload.name).toBe("@changeimpact/fixture-cli-publish");
      expect(upload.version).toBe("1.0.0");
      expect(upload.sha256).toBe(originalSha256);
      expect(upload.bytes.equals(tarballBytes)).toBe(true);
      const fromTarball = readPackageManifestFromTarball(tarballPath);
      expect(fromTarball["name"]).toBe(upload.name);
      expect(fromTarball["version"]).toBe(upload.version);
    })();
  }, 60_000);
});
