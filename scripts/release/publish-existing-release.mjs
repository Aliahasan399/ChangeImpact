#!/usr/bin/env node
/* global process, fetch, setTimeout, clearTimeout, AbortController */
/**
 * Publish the already-built, immutable v1.0.0 GitHub Release assets through
 * npm trusted publishing (OIDC) without rebuilding or repacking anything.
 *
 * The workflow invokes this script only from a manually approved
 * workflow_dispatch on main. Local tests inject the GitHub client, process
 * runner, registry URL, and runtime versions; importing this module never
 * executes the CLI.
 */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  CLI_CLOSURE,
  PRIVATE_SERVER_PACKAGES,
  RELEASE_VERSION,
  tarballFileName,
} from "./cli-closure.mjs";

export const EXPECTED_REPOSITORY = "Aliahasan399/ChangeImpact";
export const EXPECTED_RELEASE_ID = 485891791;
export const EXPECTED_RELEASE_TAG = "v1.0.0";
export const EXPECTED_RELEASE_COMMIT = "69b2e819505f5548ea9dbdade2b634e4e17137f3";
export const EXPECTED_TAG_OBJECT_SHA = "49ab509f033279fd8133bb29c768a5c87affc45f";
export const ORIGINAL_BUILD_RUN_ID = "49985528305";
export const EXPECTED_PLACEHOLDER_VERSION = "0.0.0-stage";
export const EXPECTED_NPM_VERSION = "11.21.3";
export const EXPECTED_NODE_MAJOR = 24;
export const PUBLIC_REGISTRY_URL = "https://registry.npmjs.org/";
export const EXPECTED_RELEASE_VERSION = RELEASE_VERSION;
export const EXPECTED_MANIFEST_SCHEMA_VERSION = "changeimpact-cli-packages@1.0";
export const EXPECTED_REPOSITORY_URL =
  "git+https://github.com/Aliahasan399/ChangeImpact.git";

export const PROVENANCE_DISTINCTION_STATEMENT =
  "npm provenance identifies this publication workflow execution. The original build origin is established by the GitHub artifact attestation for release v1.0.0. Consumers should verify both attestations and connect them using the package tarball digest.";
export const SLSA_PROVENANCE_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
export const EXPECTED_PROVENANCE_ISSUER = "https://token.actions.githubusercontent.com";
export const EXPECTED_PROVENANCE_IDENTITY_URI = `https://github.com/${EXPECTED_REPOSITORY}/.github/workflows/release.yml@refs/heads/main`;
export const EXPECTED_SIGSTORE_VERSION = "4.1.1";
export const EXPECTED_SIGSTORE_VERIFY_VERSION = "3.1.1";

// npm publish-time malware scanning can delay a newly published version from
// becoming publicly visible (metadata and tarball) by several minutes. Poll in
// bounded steps and fail closed if visibility cannot be verified in time.
export const PUBLISH_VISIBILITY_TIMEOUT_MS = 30 * 60 * 1000;
export const PUBLISH_VISIBILITY_INITIAL_DELAY_MS = 15 * 1000;
export const PUBLISH_VISIBILITY_MAX_DELAY_MS = 120 * 1000;

export function parseVisibilityTimeoutMs(
  value,
  fallback = PUBLISH_VISIBILITY_TIMEOUT_MS,
) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }
  const text = String(value).trim();
  invariant(
    /^[0-9]+$/u.test(text),
    `PUBLISH_VISIBILITY_TIMEOUT_MS must be a positive integer number of milliseconds, found ${String(value)}`,
  );
  const parsed = Number(text);
  invariant(
    Number.isSafeInteger(parsed) && parsed > 0,
    `PUBLISH_VISIBILITY_TIMEOUT_MS must be a positive integer number of milliseconds, found ${String(value)}`,
  );
  return parsed;
}

export const PUBLISH_ORDER = Object.freeze(CLI_CLOSURE.map((entry) => entry.name));

export const EXPECTED_PACKAGE_SHA256 = Object.freeze({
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

export const EXPECTED_PACKAGE_BYTES = Object.freeze({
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

export const EXPECTED_PACKAGE_ALLOWLIST = EXPECTED_PACKAGE_SHA256;

export const EXPECTED_RELEASE_ASSETS = Object.freeze([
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

export const EXPECTED_RELEASE_ASSET_NAMES = EXPECTED_RELEASE_ASSETS;

export const EXPECTED_RELEASE_ASSET_INTEGRITY = Object.freeze({
  "changeimpact-ai-1.0.0.tgz": Object.freeze({
    bytes: 36085,
    sha256: "c33cdadc2d7496e77a0add09cb46abccf86774b99f31df24b1e679298f6a1d48",
  }),
  "changeimpact-analyzer-ts-1.0.0.tgz": Object.freeze({
    bytes: 17076,
    sha256: "f32a386cfc2355c9bfbebf709dd20fffa22148c5d467622f43c6bedf80c49839",
  }),
  "changeimpact-cli-1.0.0.cdx.json": Object.freeze({
    bytes: 29797,
    sha256: "6764f341518c12cc0ac654997979c354a03246a7e42100a435891e6ac0fbdd93",
  }),
  "changeimpact-cli-1.0.0.tgz": Object.freeze({
    bytes: 28756,
    sha256: "54513123d998101dc3bc2dddacffe5963c82d56a750575c85e68ce5e88ac859a",
  }),
  "changeimpact-core-1.0.0.tgz": Object.freeze({
    bytes: 17060,
    sha256: "1abcc5695736bd4c1303a69d376e1abc4006d879061a8de8531904e41de67817",
  }),
  "changeimpact-engine-1.0.0.tgz": Object.freeze({
    bytes: 36688,
    sha256: "b4dbdd2bc17663f526adf080f7534bdca3c32aa97cd373df74a147e4cec44970",
  }),
  "changeimpact-git-intel-1.0.0.tgz": Object.freeze({
    bytes: 50454,
    sha256: "0ca96ead1bf410d4b748933e85cb6b406be2440c290e9987696dee2311685500",
  }),
  "changeimpact-postgres-store-1.0.0.tgz": Object.freeze({
    bytes: 132651,
    sha256: "ea3d5ffb86d8d42c083822bdce65c48ce62fc88a6097027f5e097fa9a26cdfd2",
  }),
  "changeimpact-repo-intel-1.0.0.tgz": Object.freeze({
    bytes: 8141,
    sha256: "76df2d9c2a7d8fff89ea21f65d3c683bdfc6ae446ddb26a6280c7e06bccb7ec7",
  }),
  "changeimpact-report-1.0.0.tgz": Object.freeze({
    bytes: 20258,
    sha256: "42fe958de7a25ff07b35a24ae01548128a9d2d0f90390955c56a957fd2f99ef8",
  }),
  "changeimpact-server-store-1.0.0.tgz": Object.freeze({
    bytes: 23685,
    sha256: "2c4ff0e27dad0d06ddc848646cfb6adbf5555f7bae64ddcf87157e1955ebe06c",
  }),
  "cli-packages-manifest.json": Object.freeze({
    bytes: 2451,
    sha256: "485117deefd05fe58cba597271b5d2d145c76ca33a3eb08ae9a8723fc263b98e",
  }),
  "license-report.json": Object.freeze({
    bytes: 24249,
    sha256: "d1103800508125881c78d906b9d115a6e63dd9e20ce1a1bebbd38ae966976907",
  }),
  SHA256SUMS: Object.freeze({
    bytes: 1254,
    sha256: "d7a434468e9f7437efeff7628ded7f2fbfb915ca3e503e43d881e7903192de18",
  }),
});

export const RELEASE_IDENTITY_API_PATHS = Object.freeze({
  release: `/repos/${EXPECTED_REPOSITORY}/releases/${EXPECTED_RELEASE_ID}`,
  tagRef: `/repos/${EXPECTED_REPOSITORY}/git/ref/tags/${EXPECTED_RELEASE_TAG}`,
  tagObject: `/repos/${EXPECTED_REPOSITORY}/git/tags/${EXPECTED_TAG_OBJECT_SHA}`,
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FORBIDDEN_TOKEN_ENV = Object.freeze(["NODE_AUTH_TOKEN", "NPM_TOKEN"]);
const GITHUB_ONLY_ENV = Object.freeze(["GH_TOKEN", "GITHUB_TOKEN"]);

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function sha512Sri(data) {
  return `sha512-${createHash("sha512").update(data).digest("base64")}`;
}

export function sha512Hex(data) {
  return createHash("sha512").update(data).digest("hex");
}

export function sha1Hex(data) {
  return createHash("sha1").update(data).digest("hex");
}

export function assertNoForbiddenTokenEnv(env = {}) {
  for (const name of FORBIDDEN_TOKEN_ENV) {
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      throw new Error(`forbidden environment variable must not be present: ${name}`);
    }
  }
}

/**
 * Build the environment for child processes. npm trusted publishing uses the
 * GitHub OIDC request variables already present in the runner environment;
 * long-lived npm tokens are forbidden and GitHub tokens stay in the parent
 * process for GitHub API calls only.
 */
export function createSubprocessEnv(env = {}) {
  assertNoForbiddenTokenEnv(env);
  const result = {};
  for (const [name, value] of Object.entries(env)) {
    if (GITHUB_ONLY_ENV.includes(name)) continue;
    if (value !== undefined) result[name] = value;
  }
  return result;
}

export function normalizeProcessResult(result) {
  const exitCode =
    typeof result?.exitCode === "number"
      ? result.exitCode
      : typeof result?.code === "number"
        ? result.code
        : typeof result?.status === "number"
          ? result.status
          : 0;
  return {
    exitCode,
    stdout: String(result?.stdout ?? ""),
    stderr: String(result?.stderr ?? ""),
  };
}

export function defaultProcessRunner(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(new Error(`failed to start ${command}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        signal,
      });
    });
  });
}

export async function verifyRuntime(options = {}) {
  const nodeVersion = String(
    options.nodeVersion ??
      (options.nodeMajor !== undefined ? `${options.nodeMajor}.0.0` : process.versions.node),
  );
  const match = /^v?(\d+)(?:\.|$)/u.exec(nodeVersion);
  const nodeMajor = match === null ? Number.NaN : Number(match[1]);
  invariant(
    nodeMajor === EXPECTED_NODE_MAJOR,
    `Node major must be ${EXPECTED_NODE_MAJOR}, found ${nodeVersion}`,
  );

  let npmVersion = options.npmVersion;
  if (npmVersion === undefined) {
    const runner = options.processRunner ?? defaultProcessRunner;
    const env = createSubprocessEnv(
      options.env === undefined ? process.env : options.env,
    );
    const result = normalizeProcessResult(
      await runner("npm", ["--version"], {
        cwd: options.cwd ?? process.cwd(),
        env,
        shell: false,
      }),
    );
    invariant(
      result.exitCode === 0,
      `could not determine npm version (exit ${result.exitCode}): ${result.stderr}`,
    );
    npmVersion = result.stdout.trim();
  }
  npmVersion = String(npmVersion).trim();
  invariant(
    npmVersion === EXPECTED_NPM_VERSION,
    `npm version must be exactly ${EXPECTED_NPM_VERSION}, found ${npmVersion}`,
  );
  return Object.freeze({ nodeVersion, nodeMajor, npmVersion });
}

export function createGitHubClient({
  token,
  fetchImpl = fetch,
  apiBase = "https://api.github.com",
} = {}) {
  invariant(
    typeof token === "string" && token.length > 0,
    "GH_TOKEN or GITHUB_TOKEN is required for GitHub API access",
  );
  const base = apiBase.replace(/\/+$/u, "");
  const baseUrl = new URL(base);

  async function getJson(apiPath) {
    const url = new URL(apiPath, `${base}/`);
    invariant(url.origin === baseUrl.origin, `refusing non-GitHub API URL: ${url.toString()}`);
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "changeimpact-publish-existing-release",
      },
      redirect: "error",
    });
    const text = await response.text();
    invariant(
      response.status >= 200 && response.status < 300,
      `GitHub API GET ${apiPath} failed with HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`GitHub API GET ${apiPath} returned invalid JSON`);
    }
  }

  async function downloadAsset(assetUrl) {
    let currentUrl;
    try {
      currentUrl = new URL(assetUrl);
    } catch {
      throw new Error(`invalid GitHub release asset URL: ${String(assetUrl)}`);
    }
    invariant(
      currentUrl.origin === baseUrl.origin,
      "refusing to send the GitHub token to a non-GitHub API URL",
    );
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const headers = {
        Accept: "application/octet-stream",
        "User-Agent": "changeimpact-publish-existing-release",
      };
      if (currentUrl.origin === baseUrl.origin) {
        headers.Authorization = `Bearer ${token}`;
        headers["X-GitHub-Api-Version"] = "2022-11-28";
      }
      const response = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        invariant(typeof location === "string" && location.length > 0, "GitHub asset redirect has no location");
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error("GitHub asset redirect returned an invalid URL");
        }
        invariant(
          nextUrl.protocol === "https:" || nextUrl.protocol === "http:",
          "GitHub asset redirect must use HTTP(S)",
        );
        currentUrl = nextUrl;
        continue;
      }
      invariant(
        response.status === 200,
        `GitHub release asset download failed with HTTP ${response.status}`,
      );
      return Buffer.from(await response.arrayBuffer());
    }
    throw new Error("GitHub release asset download exceeded redirect limit");
  }

  return { getJson, downloadAsset };
}

export async function verifyReleaseIdentity(githubClient) {
  invariant(
    githubClient !== null &&
      typeof githubClient === "object" &&
      typeof githubClient.getJson === "function",
    "a GitHub API client with getJson() is required",
  );
  const release = await githubClient.getJson(RELEASE_IDENTITY_API_PATHS.release);
  invariant(release !== null && typeof release === "object", "GitHub release response is invalid");
  invariant(
    release.id === EXPECTED_RELEASE_ID,
    `release id mismatch: expected ${EXPECTED_RELEASE_ID}, found ${String(release.id)}`,
  );
  invariant(
    release.tag_name === EXPECTED_RELEASE_TAG,
    `release tag mismatch: expected ${EXPECTED_RELEASE_TAG}, found ${String(release.tag_name)}`,
  );
  invariant(release.draft === false, "expected GitHub Release must not be a draft");
  invariant(release.prerelease === false, "expected GitHub Release must not be a prerelease");
  // Deliberately ignore release.target_commitish: only the annotated tag object
  // and its peeled commit establish the source identity below.

  const tagRef = await githubClient.getJson(RELEASE_IDENTITY_API_PATHS.tagRef);
  invariant(tagRef !== null && typeof tagRef === "object", "GitHub tag ref response is invalid");
  invariant(
    tagRef.ref === `refs/tags/${EXPECTED_RELEASE_TAG}`,
    `tag ref mismatch: expected refs/tags/${EXPECTED_RELEASE_TAG}, found ${String(tagRef.ref)}`,
  );
  invariant(
    tagRef.object?.type === "tag",
    `tag ref must point to an annotated tag object, found ${String(tagRef.object?.type)}`,
  );
  invariant(
    tagRef.object?.sha === EXPECTED_TAG_OBJECT_SHA,
    `annotated tag object mismatch: expected ${EXPECTED_TAG_OBJECT_SHA}, found ${String(tagRef.object?.sha)}`,
  );

  const tagObject = await githubClient.getJson(RELEASE_IDENTITY_API_PATHS.tagObject);
  invariant(tagObject !== null && typeof tagObject === "object", "GitHub tag object response is invalid");
  invariant(
    tagObject.tag === EXPECTED_RELEASE_TAG,
    `annotated tag name mismatch: expected ${EXPECTED_RELEASE_TAG}, found ${String(tagObject.tag)}`,
  );
  invariant(
    tagObject.object?.type === "commit",
    `annotated tag must peel to a commit, found ${String(tagObject.object?.type)}`,
  );
  invariant(
    tagObject.object?.sha === EXPECTED_RELEASE_COMMIT,
    `release source commit mismatch: expected ${EXPECTED_RELEASE_COMMIT}, found ${String(tagObject.object?.sha)}`,
  );

  return {
    repository: EXPECTED_REPOSITORY,
    releaseId: EXPECTED_RELEASE_ID,
    releaseTag: EXPECTED_RELEASE_TAG,
    tagObjectSha: EXPECTED_TAG_OBJECT_SHA,
    sourceCommit: EXPECTED_RELEASE_COMMIT,
    originalBuildRunId: ORIGINAL_BUILD_RUN_ID,
    assets: release.assets,
  };
}

export function validateReleaseAssetInventory(
  assets,
  expectedIntegrity = EXPECTED_RELEASE_ASSET_INTEGRITY,
) {
  invariant(Array.isArray(assets), "GitHub Release assets must be an array");
  const expectedNames = Object.keys(expectedIntegrity).sort();
  const seen = new Map();
  const duplicates = new Set();
  for (const asset of assets) {
    invariant(
      asset !== null && typeof asset === "object" && typeof asset.name === "string",
      "GitHub Release contains an asset without a valid name",
    );
    if (seen.has(asset.name)) duplicates.add(asset.name);
    seen.set(asset.name, asset);
  }
  invariant(duplicates.size === 0, `duplicate release assets: ${[...duplicates].sort().join(", ")}`);
  const actualNames = [...seen.keys()].sort();
  const missing = expectedNames.filter((name) => !seen.has(name));
  const extra = actualNames.filter((name) => !Object.prototype.hasOwnProperty.call(expectedIntegrity, name));
  invariant(missing.length === 0, `missing release assets: ${missing.join(", ")}`);
  invariant(extra.length === 0, `unexpected release assets: ${extra.join(", ")}`);

  const validated = [];
  for (const name of expectedNames) {
    const asset = seen.get(name);
    const expected = expectedIntegrity[name];
    invariant(
      typeof asset.url === "string" && asset.url.length > 0,
      `release asset ${name} is missing its API asset URL`,
    );
    if (asset.size !== undefined && asset.size !== null) {
      invariant(
        asset.size === expected.bytes,
        `release asset ${name} API size mismatch: expected ${expected.bytes}, found ${String(asset.size)}`,
      );
    }
    if (asset.digest !== undefined && asset.digest !== null) {
      invariant(
        asset.digest === `sha256:${expected.sha256}`,
        `release asset ${name} API digest mismatch: expected sha256:${expected.sha256}, found ${String(asset.digest)}`,
      );
    }
    validated.push({
      name,
      url: asset.url,
      expectedBytes: expected.bytes,
      expectedSha256: expected.sha256,
    });
  }
  return validated;
}

export function validateLocalInventory(assetsDir, expectedNames = EXPECTED_RELEASE_ASSETS) {
  invariant(typeof assetsDir === "string" && assetsDir.length > 0, "assetsDir is required");
  invariant(existsSync(assetsDir), `assets directory does not exist: ${assetsDir}`);
  const dirInfo = lstatSync(assetsDir);
  invariant(dirInfo.isDirectory(), `assets path is not a directory: ${assetsDir}`);
  const actualNames = readdirSync(assetsDir).sort();
  const expectedSet = new Set(expectedNames);
  const actualSet = new Set(actualNames);
  const missing = expectedNames.filter((name) => !actualSet.has(name)).sort();
  const unexpected = actualNames.filter((name) => !expectedSet.has(name));
  invariant(missing.length === 0, `missing local release assets: ${missing.join(", ")}`);
  invariant(unexpected.length === 0, `unexpected local release assets: ${unexpected.join(", ")}`);
  for (const name of [...expectedNames].sort()) {
    const fileInfo = lstatSync(path.join(assetsDir, name));
    invariant(fileInfo.isFile(), `release asset is not a regular file: ${name}`);
  }
  return [...expectedNames].sort();
}

function assertEmptyOrMissingAssetsDir(assetsDir) {
  if (!existsSync(assetsDir)) return;
  const info = lstatSync(assetsDir);
  invariant(info.isDirectory(), `assets path exists and is not a directory: ${assetsDir}`);
  invariant(
    readdirSync(assetsDir).length === 0,
    `refusing to download into an existing non-empty assets directory: ${assetsDir}`,
  );
}

export async function downloadReleaseAssets({
  githubClient,
  assetsDir,
  release,
  expectedAssetIntegrity = EXPECTED_RELEASE_ASSET_INTEGRITY,
}) {
  invariant(typeof assetsDir === "string" && assetsDir.length > 0, "assetsDir is required");
  invariant(
    githubClient !== null &&
      typeof githubClient === "object" &&
      typeof githubClient.downloadAsset === "function",
    "a GitHub API client with downloadAsset() is required",
  );
  const resolvedDir = path.resolve(assetsDir);
  const expectedNames = Object.keys(expectedAssetIntegrity).sort();
  // Validate the complete remote inventory and output directory before any write.
  const inventory = validateReleaseAssetInventory(release?.assets, expectedAssetIntegrity);
  assertEmptyOrMissingAssetsDir(resolvedDir);

  const downloaded = [];
  for (const asset of inventory) {
    const bytes = Buffer.from(await githubClient.downloadAsset(asset.url));
    invariant(
      bytes.length === asset.expectedBytes,
      `downloaded size mismatch for ${asset.name}: expected ${asset.expectedBytes}, found ${bytes.length}`,
    );
    invariant(
      sha256Hex(bytes) === asset.expectedSha256,
      `downloaded SHA-256 mismatch for ${asset.name}`,
    );
    downloaded.push({ ...asset, bytes });
  }

  mkdirSync(resolvedDir, { recursive: true });
  for (const asset of downloaded) {
    writeFileSync(path.join(resolvedDir, asset.name), asset.bytes, { flag: "wx" });
  }
  validateLocalInventory(resolvedDir, expectedNames);
  return {
    assetsDir: resolvedDir,
    assets: downloaded.map((asset) => ({
      name: asset.name,
      url: asset.url,
      expectedBytes: asset.expectedBytes,
      expectedSha256: asset.expectedSha256,
    })),
  };
}

function isSafeRelativeAssetPath(relative) {
  if (typeof relative !== "string" || relative.length === 0) return false;
  if (relative.includes("\\") || relative.includes("\0")) return false;
  if (path.posix.isAbsolute(relative)) return false;
  if (path.posix.normalize(relative) !== relative) return false;
  const segments = relative.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== "..",
  );
}

export function verifyChecksumsFile(assetsDir, expectedNames = EXPECTED_RELEASE_ASSETS) {
  const checksumPath = path.join(assetsDir, "SHA256SUMS");
  invariant(existsSync(checksumPath), "SHA256SUMS is missing");
  invariant(lstatSync(checksumPath).isFile(), "SHA256SUMS is not a regular file");
  const raw = readFileSync(checksumPath, "utf8");
  const lines = raw.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const entries = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/u.exec(line);
    invariant(match !== null, `malformed SHA256SUMS line: ${line.slice(0, 80)}`);
    const expectedHash = match[1];
    const relative = match[2];
    invariant(isSafeRelativeAssetPath(relative), `unsafe SHA256SUMS path: ${relative}`);
    invariant(!entries.has(relative), `duplicate SHA256SUMS entry: ${relative}`);
    entries.set(relative, expectedHash);
  }

  const expectedNonSelf = expectedNames.filter((name) => name !== "SHA256SUMS").sort();
  invariant(
    entries.size === expectedNonSelf.length,
    `SHA256SUMS entry count mismatch: expected ${expectedNonSelf.length}, found ${entries.size}`,
  );
  for (const name of expectedNonSelf) {
    invariant(entries.has(name), `SHA256SUMS is missing an entry for ${name}`);
  }
  for (const name of entries.keys()) {
    invariant(expectedNonSelf.includes(name), `SHA256SUMS lists unexpected file ${name}`);
  }

  const actualFiles = readdirSync(assetsDir)
    .filter((name) => name !== "SHA256SUMS")
    .sort();
  invariant(
    JSON.stringify(actualFiles) === JSON.stringify(expectedNonSelf),
    `SHA256SUMS does not cover the exact release inventory: expected ${expectedNonSelf.join(", ")}, found ${actualFiles.join(", ")}`,
  );

  const root = path.resolve(assetsDir);
  for (const [relative, expectedHash] of entries) {
    const filePath = path.resolve(root, ...relative.split("/"));
    invariant(
      filePath.startsWith(`${root}${path.sep}`),
      `SHA256SUMS path escapes assets directory: ${relative}`,
    );
    invariant(existsSync(filePath), `SHA256SUMS references a missing file: ${relative}`);
    invariant(lstatSync(filePath).isFile(), `SHA256SUMS entry is not a regular file: ${relative}`);
    const actualHash = sha256Hex(readFileSync(filePath));
    invariant(actualHash === expectedHash, `checksum mismatch for ${relative}`);
  }
  return entries;
}

function readTarField(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length);
  let end = slice.length;
  for (let index = 0; index < slice.length; index += 1) {
    if (slice[index] === 0) {
      end = index;
      break;
    }
  }
  return slice.subarray(0, end).toString("utf8");
}

function parseTarOctal(buffer, offset, length) {
  const raw = readTarField(buffer, offset, length).trim();
  if (raw.length === 0) return 0;
  invariant(/^[0-7]+$/u.test(raw), `invalid tar octal field: ${raw}`);
  return Number.parseInt(raw, 8);
}

function parsePaxRecords(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number.parseInt(buffer.subarray(offset, space).toString("ascii"), 10);
    invariant(Number.isInteger(length) && length > 0, "invalid PAX record length");
    const recordEnd = offset + length;
    invariant(recordEnd <= buffer.length, "truncated PAX record");
    const record = buffer.subarray(space + 1, recordEnd).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) {
      let value = record.slice(equals + 1);
      if (value.endsWith("\n")) value = value.slice(0, -1);
      records[record.slice(0, equals)] = value;
    }
    offset = recordEnd;
  }
  return records;
}

/**
 * Pure Node tar reader for gzip-decompressed tar buffers. Supports ustar
 * prefix paths plus GNU long-name and PAX extended headers used by npm/pnpm
 * tarballs; it never invokes an external tar process.
 */
export function parseTarBuffer(tarBuffer) {
  invariant(Buffer.isBuffer(tarBuffer), "tar buffer must be a Buffer");
  const entries = [];
  let offset = 0;
  let longName = null;
  let pax = {};
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readTarField(header, 0, 100);
    const prefix = readTarField(header, 345, 155);
    const baseName = prefix.length > 0 ? `${prefix}/${name}` : name;
    const size = parseTarOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] === 0 ? 0x30 : header[156]);
    const dataStart = offset + 512;
    const effectiveSize = pax.size !== undefined ? Number(pax.size) : size;
    invariant(
      Number.isSafeInteger(effectiveSize) && effectiveSize >= 0,
      "invalid tar entry size",
    );
    invariant(dataStart + effectiveSize <= tarBuffer.length, "truncated tar entry");
    const data = tarBuffer.subarray(dataStart, dataStart + effectiveSize);

    if (typeflag === "L") {
      longName = data.toString("utf8").replace(/\0+$/u, "");
    } else if (typeflag === "x") {
      pax = { ...pax, ...parsePaxRecords(data) };
    } else if (typeflag === "g") {
      // Global PAX headers do not describe package contents; keep moving.
    } else {
      const entryName = (longName ?? pax.path ?? baseName).replace(/^\.\//u, "");
      entries.push({
        name: entryName,
        type: typeflag,
        size: effectiveSize,
        data: Buffer.from(data),
      });
      longName = null;
      pax = {};
    }
    offset = dataStart + Math.ceil(effectiveSize / 512) * 512;
  }
  return entries;
}

export function readPackageManifestFromTarball(tarballPath) {
  let tarBuffer;
  try {
    tarBuffer = gunzipSync(readFileSync(tarballPath));
  } catch (error) {
    throw new Error(
      `cannot gunzip tarball ${path.basename(tarballPath)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const entries = parseTarBuffer(tarBuffer);
  const manifestEntry = entries.find(
    (entry) => (entry.type === "0" || entry.type === "\0") && entry.name === "package/package.json",
  );
  invariant(
    manifestEntry !== undefined,
    `${path.basename(tarballPath)} does not contain package/package.json`,
  );
  try {
    return JSON.parse(manifestEntry.data.toString("utf8"));
  } catch {
    throw new Error(`${path.basename(tarballPath)} package/package.json is not valid JSON`);
  }
}

function validateTarballManifest(pkg, closureEntry, index, orderIndex, closureNames) {
  const label = closureEntry.name;
  invariant(pkg !== null && typeof pkg === "object" && !Array.isArray(pkg), `${label}: package.json is invalid`);
  invariant(pkg.name === closureEntry.name, `${label}: internal package name is ${String(pkg.name)}`);
  invariant(
    pkg.version === RELEASE_VERSION,
    `${label}: internal package version is ${String(pkg.version)}, expected ${RELEASE_VERSION}`,
  );
  invariant(pkg.license === "MIT", `${label}: internal package license must be MIT`);
  invariant(pkg.private !== true, `${label}: internal package must not be private`);
  invariant(
    pkg.publishConfig?.access === "public",
    `${label}: publishConfig.access must be public`,
  );
  invariant(pkg.engines?.node === ">=24", `${label}: engines.node must be >=24`);
  invariant(
    pkg.repository?.url === EXPECTED_REPOSITORY_URL,
    `${label}: repository.url must be ${EXPECTED_REPOSITORY_URL}`,
  );
  invariant(
    pkg.repository?.directory === closureEntry.dir,
    `${label}: repository.directory must be ${closureEntry.dir}, found ${String(pkg.repository?.directory)}`,
  );

  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const map = pkg[field];
    if (map === undefined) continue;
    invariant(
      map !== null && typeof map === "object" && !Array.isArray(map),
      `${label}: ${field} must be an object`,
    );
    for (const [depName, range] of Object.entries(map)) {
      invariant(
        typeof range === "string" && !range.includes("workspace:"),
        `${label}: dependency ${depName} uses workspace protocol (${String(range)})`,
      );
      invariant(
        !PRIVATE_SERVER_PACKAGES.includes(depName),
        `${label}: must not depend on private server package ${depName}`,
      );
      if (depName.startsWith("@changeimpact/")) {
        invariant(
          closureNames.has(depName),
          `${label}: depends on ${depName} outside the CLI closure`,
        );
        invariant(
          range === RELEASE_VERSION,
          `${label}: dependency ${depName} must be pinned to ${RELEASE_VERSION}, found ${String(range)}`,
        );
        const dependencyIndex = orderIndex.get(depName);
        invariant(
          dependencyIndex !== undefined && dependencyIndex < index,
          `${label}: dependency order violation: ${depName} must appear before ${label}`,
        );
      }
    }
  }
}

export function validatePackageClosure({
  assetsDir,
  manifest,
  expectedPackageSha256 = EXPECTED_PACKAGE_SHA256,
  closureEntries = CLI_CLOSURE,
}) {
  const root = path.resolve(assetsDir);
  invariant(
    manifest !== null && typeof manifest === "object" && !Array.isArray(manifest),
    "cli-packages-manifest.json is not an object",
  );
  invariant(
    manifest.schemaVersion === EXPECTED_MANIFEST_SCHEMA_VERSION,
    `manifest schemaVersion mismatch: expected ${EXPECTED_MANIFEST_SCHEMA_VERSION}, found ${String(manifest.schemaVersion)}`,
  );
  invariant(
    manifest.version === RELEASE_VERSION,
    `manifest version mismatch: expected ${RELEASE_VERSION}, found ${String(manifest.version)}`,
  );
  invariant(
    Array.isArray(manifest.packages) && manifest.packages.length === closureEntries.length,
    `manifest must list exactly ${closureEntries.length} packages in CLI_CLOSURE order`,
  );

  const orderIndex = new Map(closureEntries.map((entry, index) => [entry.name, index]));
  const closureNames = new Set(orderIndex.keys());
  const allowlistNames = Object.keys(expectedPackageSha256).sort();
  const expectedAllowlistNames = [...closureNames].sort();
  invariant(
    JSON.stringify(allowlistNames) === JSON.stringify(expectedAllowlistNames),
    "hardcoded package SHA-256 allowlist must cover exactly the ten CLI closure packages",
  );

  const packages = [];
  for (let index = 0; index < closureEntries.length; index += 1) {
    const closureEntry = closureEntries[index];
    const item = manifest.packages[index];
    invariant(item !== null && typeof item === "object" && !Array.isArray(item), `manifest package ${index} is invalid`);
    invariant(
      item.name === closureEntry.name,
      `manifest package order mismatch at index ${index}: expected ${closureEntry.name}, found ${String(item.name)}`,
    );
    invariant(
      item.version === RELEASE_VERSION,
      `${closureEntry.name}: manifest version must be ${RELEASE_VERSION}`,
    );
    const expectedTarball = tarballFileName(closureEntry.name);
    invariant(
      item.tarball === expectedTarball,
      `${closureEntry.name}: manifest tarball must be ${expectedTarball}, found ${String(item.tarball)}`,
    );
    const tarballPath = path.join(root, expectedTarball);
    invariant(existsSync(tarballPath), `${closureEntry.name}: missing tarball ${expectedTarball}`);
    invariant(lstatSync(tarballPath).isFile(), `${closureEntry.name}: tarball is not a regular file`);
    const bytes = readFileSync(tarballPath);
    const actualBytes = bytes.length;
    const actualSha256 = sha256Hex(bytes);
    invariant(
      Number.isInteger(item.bytes) && item.bytes === actualBytes,
      `${closureEntry.name}: manifest bytes mismatch: expected ${String(item.bytes)}, actual ${actualBytes}`,
    );
    invariant(
      typeof item.sha256 === "string" && /^[0-9a-f]{64}$/u.test(item.sha256) && item.sha256 === actualSha256,
      `${closureEntry.name}: manifest sha256 mismatch`,
    );
    const allowedHash = expectedPackageSha256[closureEntry.name];
    invariant(
      typeof allowedHash === "string" && actualSha256 === allowedHash,
      `${closureEntry.name}: tarball SHA-256 does not match the hardcoded allowlist`,
    );
    const packageJson = readPackageManifestFromTarball(tarballPath);
    validateTarballManifest(packageJson, closureEntry, index, orderIndex, closureNames);
    packages.push({
      name: closureEntry.name,
      version: RELEASE_VERSION,
      tarball: expectedTarball,
      tarballPath,
      bytes: actualBytes,
      sha256: actualSha256,
      dependencies: packageJson.dependencies ?? {},
    });
  }
  return packages;
}

export async function defaultVerifyCliPackages(assetsDir, options = {}) {
  const runner = options.processRunner ?? defaultProcessRunner;
  const env = createSubprocessEnv(options.env === undefined ? process.env : options.env);
  const verifierPath = path.join(REPO_ROOT, "scripts/release/verify-cli-packages.mjs");
  const result = normalizeProcessResult(
    await runner(process.execPath, [verifierPath, path.resolve(assetsDir)], {
      cwd: options.cwd ?? REPO_ROOT,
      env,
      shell: false,
    }),
  );
  invariant(
    result.exitCode === 0,
    `existing verify-cli-packages.mjs failed (exit ${result.exitCode})\n${result.stdout}${result.stderr}`,
  );
  return result;
}

export async function validateExistingReleaseAssets(assetsDir, options = {}) {
  const expectedReleaseAssets = options.expectedReleaseAssets ?? EXPECTED_RELEASE_ASSETS;
  const expectedPackageSha256 = options.expectedPackageSha256 ?? EXPECTED_PACKAGE_SHA256;
  const resolvedDir = path.resolve(assetsDir);
  validateLocalInventory(resolvedDir, expectedReleaseAssets);
  const checksums = verifyChecksumsFile(resolvedDir, expectedReleaseAssets);
  const manifestPath = path.join(resolvedDir, "cli-packages-manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("cli-packages-manifest.json is not valid JSON");
  }
  const packages = validatePackageClosure({
    assetsDir: resolvedDir,
    manifest,
    expectedPackageSha256,
  });
  for (const pkg of packages) {
    invariant(
      checksums.get(pkg.tarball) === pkg.sha256,
      `${pkg.name}: tarball SHA-256 does not match SHA256SUMS`,
    );
  }

  if (typeof options.verifyCliPackages === "function") {
    await options.verifyCliPackages(resolvedDir);
  } else {
    await defaultVerifyCliPackages(resolvedDir, {
      processRunner: options.processRunner,
      env: options.env,
      cwd: options.cwd,
    });
  }
  return { assetsDir: resolvedDir, manifest, checksums, packages };
}

function ensureTrailingSlash(value) {
  return value.endsWith("/") ? value : `${value}/`;
}

export function normalizeRegistryUrl(registryUrl) {
  const text = String(registryUrl);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`invalid npm registry URL: ${text}`);
  }
  invariant(url.protocol === "https:" || url.protocol === "http:", "npm registry URL must use HTTP(S)");
  invariant(url.username === "" && url.password === "", "npm registry URL must not contain credentials");
  url.search = "";
  url.hash = "";
  url.pathname = ensureTrailingSlash(url.pathname);
  return url;
}

export function registryPackumentUrl(registryUrl, packageName) {
  const registry = normalizeRegistryUrl(registryUrl);
  invariant(
    typeof packageName === "string" && packageName.startsWith("@changeimpact/"),
    `unexpected package name: ${String(packageName)}`,
  );
  const shortName = packageName.slice("@changeimpact/".length);
  return new URL(`@changeimpact%2f${shortName}`, registry).toString();
}

async function fetchPublicPackument(packageName, registryUrl, fetchImpl) {
  const url = registryPackumentUrl(registryUrl, packageName);
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "manual",
  });
  if (response.status === 404) {
    throw new Error(`${packageName}: public registry packument returned HTTP 404; package must already exist`);
  }
  if (response.status !== 200) {
    throw new Error(`${packageName}: public registry packument request failed with HTTP ${response.status}`);
  }
  let packument;
  try {
    packument = await response.json();
  } catch {
    throw new Error(`${packageName}: public registry packument is not valid JSON`);
  }
  invariant(
    packument !== null && typeof packument === "object" && !Array.isArray(packument),
    `${packageName}: public registry packument is invalid`,
  );
  return { packument, url };
}

async function fetchRegistryTarball(tarballUrl, registryUrl, fetchImpl) {
  const registry = normalizeRegistryUrl(registryUrl);
  let parsed;
  try {
    parsed = new URL(tarballUrl);
  } catch {
    throw new Error(`invalid registry tarball URL: ${String(tarballUrl)}`);
  }
  invariant(
    parsed.origin === registry.origin,
    `registry tarball URL must use the configured registry origin: ${tarballUrl}`,
  );
  invariant(
    parsed.username === "" && parsed.password === "",
    "registry tarball URL must not contain credentials",
  );
  const response = await fetchImpl(parsed.toString(), {
    method: "GET",
    headers: { Accept: "application/octet-stream" },
    redirect: "manual",
  });
  invariant(response.status === 200, `registry tarball download failed with HTTP ${response.status}: ${tarballUrl}`);
  return Buffer.from(await response.arrayBuffer());
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

class RegistryRequestNetworkError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "RegistryRequestNetworkError";
  }
}

class RegistryDeadlineExceededError extends Error {
  constructor(message, lastObservation = null) {
    super(message);
    this.name = "RegistryDeadlineExceededError";
    this.lastObservation = lastObservation;
  }
}

function createVisibilityClock(now = Date.now) {
  return () => {
    const value = now();
    invariant(
      typeof value === "number" && Number.isFinite(value),
      "visibility clock must return a finite millisecond timestamp",
    );
    return value;
  };
}

function validateVisibilityTiming({ timeoutMs, initialDelayMs, maxDelayMs }) {
  invariant(
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0,
    "visibility timeoutMs must be a positive integer number of milliseconds",
  );
  invariant(
    Number.isSafeInteger(initialDelayMs) && initialDelayMs > 0,
    "visibility initialDelayMs must be a positive integer number of milliseconds",
  );
  invariant(
    Number.isSafeInteger(maxDelayMs) && maxDelayMs >= initialDelayMs,
    "visibility maxDelayMs must be an integer greater than or equal to initialDelayMs",
  );
}

async function executeRegistryRequestWithDeadline({
  deadline,
  clockNow,
  fetchImpl,
  url,
  init,
  label,
  consume,
}) {
  const remainingMs = deadline - clockNow();
  if (remainingMs <= 0) {
    throw new RegistryDeadlineExceededError(
      `${label}: deadline elapsed before starting request`,
      `${label}: deadline elapsed before request`,
    );
  }
  const controller = new AbortController();
  let deadlineError = null;
  let rejectDeadline;
  const deadlinePromise = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  const timerDelayMs = Math.max(0, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
  const timer = setTimeout(() => {
    deadlineError = new RegistryDeadlineExceededError(
      `${label}: request timed out at the visibility deadline`,
      `${label}: request timed out at deadline`,
    );
    controller.abort(deadlineError);
    rejectDeadline(deadlineError);
  }, timerDelayMs);
  try {
    let response;
    try {
      response = await Promise.race([
        Promise.resolve().then(() =>
          fetchImpl(url, { ...init, signal: controller.signal }),
        ),
        deadlinePromise,
      ]);
    } catch (error) {
      if (deadlineError !== null) throw deadlineError;
      if (error instanceof RegistryDeadlineExceededError) throw error;
      throw new RegistryRequestNetworkError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
    if (deadlineError !== null) throw deadlineError;
    try {
      return await Promise.race([
        Promise.resolve().then(() => consume(response)),
        deadlinePromise,
      ]);
    } catch (error) {
      if (deadlineError !== null) throw deadlineError;
      if (error instanceof RegistryDeadlineExceededError) throw error;
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}

function readResponseHeader(response, name) {
  const headers = response?.headers;
  if (headers === null || headers === undefined) return null;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return typeof value === "string" ? value : null;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name && typeof value === "string") return value;
    }
  }
  return null;
}

function parseRetryAfterMs(headerValue, nowMs) {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  if (/^[0-9]+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return Number.MAX_SAFE_INTEGER;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, Math.floor(timestamp - nowMs));
}

function readRetryAfterMs(response, nowMs) {
  return parseRetryAfterMs(readResponseHeader(response, "retry-after"), nowMs);
}

function isTransientRegistryStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

async function fetchPackumentForVisibility({
  packageName,
  registry,
  fetchImpl,
  now,
  deadline,
}) {
  const url = registryPackumentUrl(registry, packageName);
  try {
    return await executeRegistryRequestWithDeadline({
      deadline,
      clockNow: now,
      fetchImpl,
      url,
      init: {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
      },
      label: `${packageName}: public registry packument`,
      consume: async (response) => {
        const status = response.status;
        const retryAfterMs = readRetryAfterMs(response, now());
        if (status === 404) {
          return {
            ready: false,
            retryAfterMs,
            reason: `${packageName}: public registry packument is not yet available (HTTP 404)`,
          };
        }
        if (isTransientRegistryStatus(status)) {
          return {
            ready: false,
            retryAfterMs,
            reason: `${packageName}: public registry packument returned transient HTTP ${status}`,
          };
        }
        invariant(
          status === 200,
          `${packageName}: public registry packument request failed with HTTP ${status}`,
        );
        let text;
        try {
          text = await response.text();
        } catch (error) {
          throw new RegistryRequestNetworkError(
            `body read failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        let packument;
        try {
          packument = JSON.parse(text);
        } catch {
          throw new Error(`${packageName}: public registry packument is not valid JSON`);
        }
        invariant(
          isObjectRecord(packument),
          `${packageName}: public registry packument is invalid`,
        );
        return { ready: true, packument };
      },
    });
  } catch (error) {
    if (error instanceof RegistryDeadlineExceededError) throw error;
    if (error instanceof RegistryRequestNetworkError) {
      return {
        ready: false,
        retryAfterMs: null,
        reason: `${packageName}: public registry packument request failed: ${error.message}`,
      };
    }
    throw error;
  }
}

async function fetchRegistryTarballForVisibility({
  tarballUrl,
  registry,
  fetchImpl,
  now,
  deadline,
}) {
  let parsed;
  try {
    parsed = new URL(tarballUrl);
  } catch {
    throw new Error(`invalid registry tarball URL: ${String(tarballUrl)}`);
  }
  invariant(
    parsed.origin === registry.origin,
    `registry tarball URL must use the configured registry origin: ${tarballUrl}`,
  );
  invariant(
    parsed.username === "" && parsed.password === "",
    "registry tarball URL must not contain credentials",
  );
  try {
    return await executeRegistryRequestWithDeadline({
      deadline,
      clockNow: now,
      fetchImpl,
      url: parsed.toString(),
      init: {
        method: "GET",
        headers: { Accept: "application/octet-stream" },
        redirect: "manual",
      },
      label: "registry tarball",
      consume: async (response) => {
        const status = response.status;
        const retryAfterMs = readRetryAfterMs(response, now());
        if (status === 404) {
          return {
            ready: false,
            retryAfterMs,
            reason: `registry tarball is not yet available (HTTP 404): ${tarballUrl}`,
          };
        }
        if (isTransientRegistryStatus(status)) {
          return {
            ready: false,
            retryAfterMs,
            reason: `registry tarball download returned transient HTTP ${status}: ${tarballUrl}`,
          };
        }
        invariant(
          status === 200,
          `registry tarball download failed with HTTP ${status}: ${tarballUrl}`,
        );
        let bytes;
        try {
          bytes = Buffer.from(await response.arrayBuffer());
        } catch (error) {
          throw new RegistryRequestNetworkError(
            `body download failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        return { ready: true, bytes };
      },
    });
  } catch (error) {
    if (error instanceof RegistryDeadlineExceededError) throw error;
    if (error instanceof RegistryRequestNetworkError) {
      return {
        ready: false,
        retryAfterMs: null,
        reason: `registry tarball download failed: ${error.message}`,
      };
    }
    throw error;
  }
}

function createRegistryVisibilityTimeoutError({
  packageName,
  version,
  timeoutMs,
  attempts,
  lastObservation,
}) {
  return new Error(
    `${packageName}@${version}: npm accepted publication but availability could not be verified within ${timeoutMs} ms (${attempts} attempts; last observation: ${lastObservation}). The published package may still be under npm malware scanning or propagation delay; no second publish was attempted. Wait until ${packageName}@${version} is publicly visible, then rerun the gated publish-existing-release workflow so preflight cryptographically verifies and skips it.`,
  );
}

function verifyRegistryTarballBytes({
  packageName,
  bytes,
  expectedBytes,
  expectedSha256,
  expectedIntegrity,
  expectedShasum,
}) {
  invariant(
    bytes.length === expectedBytes,
    `${packageName}: registry tarball size mismatch: expected ${expectedBytes}, found ${bytes.length}`,
  );
  invariant(sha256Hex(bytes) === expectedSha256, `${packageName}: registry tarball SHA-256 mismatch`);
  invariant(sha512Sri(bytes) === expectedIntegrity, `${packageName}: registry tarball SHA-512 integrity mismatch`);
  invariant(sha1Hex(bytes) === expectedShasum, `${packageName}: registry tarball SHA-1 shasum mismatch`);
}

function isRegistryOriginUrl(value, registry) {
  try {
    const url = new URL(value);
    return (
      url.origin === registry.origin &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function isObjectRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function npmPackagePurl(packageName, version = RELEASE_VERSION) {
  const encodedName = encodeURIComponent(packageName).replace(/%2F/giu, "/");
  return `pkg:npm/${encodedName}@${version}`;
}

function decodeDssEStatement(entry, packageName) {
  const bundle = entry?.bundle;
  invariant(isObjectRecord(bundle), `${packageName}: npm SLSA attestation is missing bundle`);
  invariant(
    typeof bundle.mediaType === "string" &&
      (/^application\/vnd\.dev\.sigstore\.bundle\+json;version=\d\.\d/u.test(bundle.mediaType) ||
        /^application\/vnd\.dev\.sigstore\.bundle\.v\d\.\d\+json/u.test(bundle.mediaType)),
    `${packageName}: npm SLSA attestation bundle mediaType is invalid`,
  );
  invariant(
    isObjectRecord(bundle.verificationMaterial),
    `${packageName}: npm SLSA attestation bundle is missing verificationMaterial`,
  );
  const envelope = bundle.dsseEnvelope;
  invariant(isObjectRecord(envelope), `${packageName}: npm SLSA attestation is missing dsseEnvelope`);
  invariant(
    envelope.payloadType === "application/vnd.in-toto+json",
    `${packageName}: npm SLSA attestation DSSE payloadType must be application/vnd.in-toto+json`,
  );
  invariant(
    typeof envelope.payload === "string" && envelope.payload.length > 0,
    `${packageName}: npm SLSA attestation DSSE payload is missing`,
  );
  invariant(
    Array.isArray(envelope.signatures) &&
      envelope.signatures.length > 0 &&
      envelope.signatures.every(
        (signature) =>
          isObjectRecord(signature) &&
          typeof signature.sig === "string" &&
          signature.sig.length > 0,
      ),
    `${packageName}: npm SLSA attestation DSSE signatures are missing`,
  );
  let statement;
  try {
    statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
  } catch {
    throw new Error(`${packageName}: npm SLSA attestation DSSE payload is not valid base64 JSON`);
  }
  invariant(
    isObjectRecord(statement),
    `${packageName}: npm SLSA attestation DSSE payload must be an in-toto statement object`,
  );
  return statement;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function readPackageVersion(packageJsonPath, label) {
  if (!existsSync(packageJsonPath)) {
    throw new Error(`${label} package.json not found at ${packageJsonPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch (error) {
    throw new Error(`failed to parse ${label} package.json`, { cause: error });
  }
  if (!isObjectRecord(parsed) || typeof parsed.version !== "string") {
    throw new Error(`${label} package.json has no valid version`);
  }
  return parsed.version;
}

export function resolveNpmInstallationRoot(execPath = process.execPath) {
  const execDir = path.dirname(path.resolve(execPath));
  const candidates = [
    path.join(execDir, "node_modules", "npm"),
    path.resolve(execDir, "..", "lib", "node_modules", "npm"),
    path.join(execDir, "lib", "node_modules", "npm"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  throw new Error(`could not locate the npm installation bundled with ${String(execPath)}`);
}

/**
 * Creates the official Sigstore verifier bundled with npm CLI 11.21.3 (Node
 * 24.24.0). `npm audit signatures` itself calls sigstore.verify without a
 * certificate issuer/SAN policy, so this wrapper invokes the same official
 * `sigstore` verifier (`sigstore@4.1.1`, `@sigstore/verify@3.1.1`) with an
 * explicit Fulcio issuer and exact GitHub Actions workflow identity policy.
 * Versions are pinned and asserted at runtime; TUF metadata is fetched and
 * validated against the built-in Sigstore trust root via @sigstore/tuf.
 */
export async function createOfficialSigstoreVerifier({
  npmRoot,
  tufCachePath,
  identityUri = EXPECTED_PROVENANCE_IDENTITY_URI,
  issuer = EXPECTED_PROVENANCE_ISSUER,
} = {}) {
  const resolvedNpmRoot = npmRoot ?? resolveNpmInstallationRoot();
  const npmVersion = readPackageVersion(path.join(resolvedNpmRoot, "package.json"), "npm");
  invariant(
    npmVersion === EXPECTED_NPM_VERSION,
    `npm CLI ${EXPECTED_NPM_VERSION} is required for Sigstore verification, found ${npmVersion}`,
  );
  const sigstoreRoot = path.join(resolvedNpmRoot, "node_modules", "sigstore");
  const sigstoreVersion = readPackageVersion(
    path.join(sigstoreRoot, "package.json"),
    "bundled sigstore",
  );
  invariant(
    sigstoreVersion === EXPECTED_SIGSTORE_VERSION,
    `bundled sigstore ${EXPECTED_SIGSTORE_VERSION} is required, found ${sigstoreVersion}`,
  );
  const verifyPackageCandidates = [
    path.join(resolvedNpmRoot, "node_modules", "@sigstore", "verify", "package.json"),
    path.join(sigstoreRoot, "node_modules", "@sigstore", "verify", "package.json"),
  ];
  const verifyPackagePath = verifyPackageCandidates.find((candidate) => existsSync(candidate));
  invariant(
    verifyPackagePath !== undefined,
    "could not locate bundled @sigstore/verify package.json",
  );
  const verifyVersion = readPackageVersion(verifyPackagePath, "bundled @sigstore/verify");
  invariant(
    verifyVersion === EXPECTED_SIGSTORE_VERIFY_VERSION,
    `bundled @sigstore/verify ${EXPECTED_SIGSTORE_VERIFY_VERSION} is required, found ${verifyVersion}`,
  );
  invariant(
    typeof identityUri === "string" && identityUri.length > 0,
    "Sigstore certificate identity URI policy must be a non-empty string",
  );
  invariant(
    typeof issuer === "string" && issuer.length > 0,
    "Sigstore certificate issuer policy must be a non-empty string",
  );
  const requireFromNpm = createRequire(path.join(resolvedNpmRoot, "package.json"));
  let sigstore;
  try {
    sigstore = requireFromNpm("sigstore");
  } catch (error) {
    throw new Error("failed to load the official sigstore verifier bundled with npm", {
      cause: error,
    });
  }
  invariant(
    isObjectRecord(sigstore) && typeof sigstore.createVerifier === "function",
    "bundled sigstore module does not expose createVerifier()",
  );
  const ownsTufCache = tufCachePath === undefined;
  const resolvedTufCachePath =
    tufCachePath ?? mkdtempSync(path.join(os.tmpdir(), "changeimpact-sigstore-tuf-"));
  let verifier;
  try {
    verifier = await sigstore.createVerifier({
      tufCachePath: resolvedTufCachePath,
      tufForceCache: false,
      certificateIssuer: issuer,
      certificateIdentityURI: `^${escapeRegExp(identityUri)}$`,
      retry: { retries: 2 },
      timeout: 20_000,
    });
  } catch (error) {
    if (ownsTufCache) rmSync(resolvedTufCachePath, { recursive: true, force: true });
    throw new Error(
      `failed to initialize official Sigstore verifier with TUF trust root: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return {
    async verify(bundle) {
      return await verifier.verify(bundle);
    },
    cleanup() {
      if (ownsTufCache) rmSync(resolvedTufCachePath, { recursive: true, force: true });
    },
  };
}

/**
 * Verifies the actual npm registry attestation endpoint response structure
 * (observed from registry.npmjs.org): `{ attestations: [{ predicateType,
 * bundle: { mediaType, verificationMaterial, dsseEnvelope } }] }`. The SLSA
 * v1 entry is cryptographically verified using npm's official Sigstore
 * verifier: DSSE signature, certificate chain to the trusted Sigstore TUF
 * root, Fulcio issuer, GitHub Actions workflow identity, and transparency-log
 * inclusion/body. The decoded in-toto v1 statement must have exactly one
 * subject naming the expected package PURL with the expected SHA-512 digest.
 */
export async function verifyNpmProvenance(options) {
  const {
    sigstoreVerifier,
    tufCachePath,
    expectedIdentityUri = EXPECTED_PROVENANCE_IDENTITY_URI,
    expectedIssuer = EXPECTED_PROVENANCE_ISSUER,
    now = Date.now,
    sleep = delay,
    deadline,
    timeoutMs = PUBLISH_VISIBILITY_TIMEOUT_MS,
    initialDelayMs = PUBLISH_VISIBILITY_INITIAL_DELAY_MS,
    maxDelayMs = PUBLISH_VISIBILITY_MAX_DELAY_MS,
  } = options;
  validateVisibilityTiming({ timeoutMs, initialDelayMs, maxDelayMs });
  const clockNow = createVisibilityClock(now);
  const effectiveDeadline = deadline ?? clockNow() + timeoutMs;
  invariant(
    typeof effectiveDeadline === "number" && Number.isFinite(effectiveDeadline),
    "visibility deadline must be a finite millisecond timestamp",
  );
  let verifier = sigstoreVerifier;
  let ownsVerifier = false;
  if (verifier === undefined) {
    verifier = await createOfficialSigstoreVerifier({
      tufCachePath,
      identityUri: expectedIdentityUri,
      issuer: expectedIssuer,
    });
    ownsVerifier = true;
  }
  invariant(
    isObjectRecord(verifier) && typeof verifier.verify === "function",
    "an injected Sigstore verifier with verify() is required",
  );
  try {
    return await verifyNpmProvenanceWithVerifier({
      ...options,
      sigstoreVerifier: verifier,
      expectedIdentityUri,
      expectedIssuer,
      deadline: effectiveDeadline,
      now: clockNow,
      sleep,
      timeoutMs,
      initialDelayMs,
      maxDelayMs,
    });
  } finally {
    if (ownsVerifier && typeof verifier.cleanup === "function") verifier.cleanup();
  }
}

async function verifyNpmProvenanceWithVerifier({
  packageName,
  version = RELEASE_VERSION,
  expectedSha512,
  attestationUrl,
  registryUrl = PUBLIC_REGISTRY_URL,
  fetchImpl = fetch,
  sigstoreVerifier,
  expectedIdentityUri,
  expectedIssuer,
  deadline,
  now = Date.now,
  sleep = delay,
  initialDelayMs = PUBLISH_VISIBILITY_INITIAL_DELAY_MS,
  maxDelayMs = PUBLISH_VISIBILITY_MAX_DELAY_MS,
}) {
  const registry = normalizeRegistryUrl(registryUrl);
  invariant(
    typeof attestationUrl === "string" && isRegistryOriginUrl(attestationUrl, registry),
    `${packageName}: dist.attestations.url must be a valid URL on the configured registry origin`,
  );
  invariant(
    typeof expectedSha512 === "string" && /^[0-9a-f]{128}$/u.test(expectedSha512),
    `${packageName}: expected SHA-512 hex digest is invalid`,
  );
  const clockNow = createVisibilityClock(now);
  invariant(
    typeof deadline === "number" && Number.isFinite(deadline),
    `${packageName}: npm attestation visibility deadline is invalid`,
  );
  let nextDelayMs = initialDelayMs;
  let lastObservation = `${packageName}: npm attestation endpoint is not yet available`;
  let responseBody;
  let responseReady = false;
  for (;;) {
    if (deadline - clockNow() <= 0) {
      throw new RegistryDeadlineExceededError(
        `${packageName}: npm attestation endpoint availability deadline exceeded before request (last observation: ${lastObservation})`,
        lastObservation,
      );
    }
    let pendingRetryAfterMs = null;
    try {
      const outcome = await executeRegistryRequestWithDeadline({
        deadline,
        clockNow,
        fetchImpl,
        url: attestationUrl,
        init: {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "manual",
        },
        label: `${packageName}: npm attestation endpoint`,
        consume: async (response) => {
          const status = response.status;
          const retryAfterMs = readRetryAfterMs(response, clockNow());
          if (status === 404) {
            return {
              ready: false,
              retryAfterMs,
              reason: `${packageName}: npm attestation endpoint is not yet available (HTTP 404)`,
            };
          }
          if (isTransientRegistryStatus(status)) {
            return {
              ready: false,
              retryAfterMs,
              reason: `${packageName}: npm attestation endpoint returned transient HTTP ${status}`,
            };
          }
          invariant(
            status === 200,
            `${packageName}: npm attestation endpoint returned HTTP ${status}`,
          );
          let text;
          try {
            text = await response.text();
          } catch (error) {
            throw new RegistryRequestNetworkError(
              `body read failed: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new Error(`${packageName}: npm attestation endpoint returned invalid JSON`);
          }
          return { ready: true, body: parsed };
        },
      });
      if (outcome.ready) {
        responseBody = outcome.body;
        responseReady = true;
      } else {
        lastObservation = outcome.reason;
        pendingRetryAfterMs = outcome.retryAfterMs;
      }
    } catch (error) {
      if (error instanceof RegistryDeadlineExceededError) {
        const observation = error.lastObservation ?? lastObservation;
        throw new RegistryDeadlineExceededError(
          `${packageName}: npm attestation endpoint availability deadline exceeded (last observation: ${observation})`,
          observation,
        );
      }
      if (error instanceof RegistryRequestNetworkError) {
        lastObservation = `${packageName}: npm attestation endpoint request failed: ${error.message}`;
        pendingRetryAfterMs = null;
      } else {
        throw error;
      }
    }
    if (responseReady) break;
    const remainingMs = deadline - clockNow();
    if (remainingMs <= 0) {
      throw new RegistryDeadlineExceededError(
        `${packageName}: npm attestation endpoint availability deadline exceeded (last observation: ${lastObservation})`,
        lastObservation,
      );
    }
    const waitMs = Math.max(nextDelayMs, pendingRetryAfterMs ?? 0);
    await sleep(Math.min(waitMs, remainingMs));
    nextDelayMs = Math.min(nextDelayMs * 2, maxDelayMs);
  }
  const body = responseBody;
  invariant(isObjectRecord(body), `${packageName}: npm attestation response must be an object`);
  invariant(
    Array.isArray(body.attestations) && body.attestations.length > 0,
    `${packageName}: npm attestation response contains no attestations`,
  );
  const slsaEntries = body.attestations.filter(
    (entry) => isObjectRecord(entry) && entry.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE,
  );
  invariant(
    slsaEntries.length > 0,
    `${packageName}: npm attestation endpoint has no ${SLSA_PROVENANCE_PREDICATE_TYPE} provenance`,
  );
  const expectedSubjectName = npmPackagePurl(packageName, version);
  const verifiedSubjects = [];
  for (const entry of slsaEntries) {
    const statement = decodeDssEStatement(entry, packageName);
    invariant(
      statement._type === "https://in-toto.io/Statement/v1",
      `${packageName}: npm SLSA provenance in-toto statement _type must be v1`,
    );
    invariant(
      statement.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE,
      `${packageName}: npm SLSA provenance statement predicateType mismatch`,
    );
    invariant(
      isObjectRecord(statement.predicate) &&
        isObjectRecord(statement.predicate.buildDefinition) &&
        isObjectRecord(statement.predicate.runDetails),
      `${packageName}: npm SLSA provenance statement is missing buildDefinition/runDetails`,
    );
    invariant(
      Array.isArray(statement.subject) && statement.subject.length === 1,
      `${packageName}: npm SLSA provenance must contain exactly one subject`,
    );
    const subject = statement.subject[0];
    invariant(
      isObjectRecord(subject) && subject.name === expectedSubjectName,
      `${packageName}: npm SLSA provenance subject package mismatch: expected ${expectedSubjectName}, found ${String(subject?.name)}`,
    );
    invariant(
      isObjectRecord(subject.digest) && subject.digest.sha512 === expectedSha512,
      `${packageName}: npm SLSA provenance subject SHA-512 digest does not match the expected package artifact digest`,
    );
    let signer;
    try {
      signer = await sigstoreVerifier.verify(entry.bundle);
    } catch (error) {
      throw new Error(
        `${packageName}: npm SLSA provenance cryptographic verification failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    invariant(
      isObjectRecord(signer) && isObjectRecord(signer.identity),
      `${packageName}: Sigstore verifier returned no signer identity`,
    );
    invariant(
      signer.identity.subjectAlternativeName === expectedIdentityUri,
      `${packageName}: Sigstore certificate identity mismatch: expected ${expectedIdentityUri}, found ${String(signer.identity.subjectAlternativeName)}`,
    );
    invariant(
      signer.identity.extensions?.issuer === expectedIssuer,
      `${packageName}: Sigstore certificate issuer mismatch: expected ${expectedIssuer}, found ${String(signer.identity.extensions?.issuer)}`,
    );
    verifiedSubjects.push({
      predicateType: statement.predicateType,
      subjectName: subject.name,
      subjectDigestSha512: subject.digest.sha512,
      certificateIssuer: signer.identity.extensions.issuer,
      certificateIdentity: signer.identity.subjectAlternativeName,
    });
  }
  return { attestationUrl, attestations: verifiedSubjects };
}

export async function planRegistryPublications({
  packages,
  registryUrl = PUBLIC_REGISTRY_URL,
  fetchImpl = fetch,
  sigstoreVerifier,
  expectedIdentityUri = EXPECTED_PROVENANCE_IDENTITY_URI,
  expectedIssuer = EXPECTED_PROVENANCE_ISSUER,
  tufCachePath,
  now = Date.now,
  sleep = delay,
  timeoutMs = PUBLISH_VISIBILITY_TIMEOUT_MS,
  initialDelayMs = PUBLISH_VISIBILITY_INITIAL_DELAY_MS,
  maxDelayMs = PUBLISH_VISIBILITY_MAX_DELAY_MS,
}) {
  invariant(Array.isArray(packages) && packages.length === CLI_CLOSURE.length, "exactly ten validated packages are required");
  validateVisibilityTiming({ timeoutMs, initialDelayMs, maxDelayMs });
  const clockNow = createVisibilityClock(now);
  const registry = normalizeRegistryUrl(registryUrl);
  const plan = [];
  for (let index = 0; index < packages.length; index += 1) {
    const pkg = packages[index];
    invariant(
      pkg?.name === CLI_CLOSURE[index].name,
      `package plan order mismatch at index ${index}: expected ${CLI_CLOSURE[index].name}`,
    );
    invariant(pkg.version === RELEASE_VERSION, `${pkg.name}: package version must be ${RELEASE_VERSION}`);
    const tarballPath = path.resolve(pkg.tarballPath);
    const tarballBytes = readFileSync(tarballPath);
    const actualBytes = tarballBytes.length;
    const actualSha256 = sha256Hex(tarballBytes);
    invariant(actualBytes === pkg.bytes, `${pkg.name}: local tarball byte count changed`);
    invariant(actualSha256 === pkg.sha256, `${pkg.name}: local tarball SHA-256 changed`);
    const expectedIntegrity = sha512Sri(tarballBytes);
    const expectedShasum = sha1Hex(tarballBytes);
    const expectedSha512 = sha512Hex(tarballBytes);
    const { packument } = await fetchPublicPackument(pkg.name, registry, fetchImpl);
    invariant(
      packument.name === undefined || packument.name === pkg.name,
      `${pkg.name}: registry packument name mismatch: ${String(packument.name)}`,
    );
    const versions = packument.versions;
    invariant(
      versions !== null && typeof versions === "object" && !Array.isArray(versions),
      `${pkg.name}: registry packument versions must be an object`,
    );
    const allowedVersions = new Set([EXPECTED_PLACEHOLDER_VERSION, RELEASE_VERSION]);
    const unexpectedVersions = Object.keys(versions).filter((version) => !allowedVersions.has(version));
    invariant(
      unexpectedVersions.length === 0,
      `${pkg.name}: unexpected published version(s) on public registry: ${unexpectedVersions.sort().join(", ")}`,
    );
    const distTags = packument["dist-tags"];
    invariant(
      distTags !== null && typeof distTags === "object" && !Array.isArray(distTags),
      `${pkg.name}: registry packument dist-tags must be an object`,
    );

    if (!Object.prototype.hasOwnProperty.call(versions, RELEASE_VERSION)) {
      invariant(
        Object.prototype.hasOwnProperty.call(versions, EXPECTED_PLACEHOLDER_VERSION) &&
          versions[EXPECTED_PLACEHOLDER_VERSION] !== null &&
          typeof versions[EXPECTED_PLACEHOLDER_VERSION] === "object",
        `${pkg.name}: placeholder version ${EXPECTED_PLACEHOLDER_VERSION} is not present`,
      );
      invariant(
        distTags.latest === EXPECTED_PLACEHOLDER_VERSION,
        `${pkg.name}: latest dist-tag must be ${EXPECTED_PLACEHOLDER_VERSION} before first publish, found ${String(distTags.latest)}`,
      );
      plan.push({
        name: pkg.name,
        version: RELEASE_VERSION,
        action: "publish",
        tarball: pkg.tarball,
        tarballPath,
        bytes: actualBytes,
        sha256: actualSha256,
        sha512: expectedSha512,
        integrity: expectedIntegrity,
        shasum: expectedShasum,
        attestationUrl: null,
      });
      continue;
    }

    invariant(
      distTags.latest === RELEASE_VERSION,
      `${pkg.name}: existing ${RELEASE_VERSION} requires latest dist-tag ${RELEASE_VERSION}, found ${String(distTags.latest)}; dist-tags are never repaired`,
    );
    const existing = versions[RELEASE_VERSION];
    invariant(
      existing !== null && typeof existing === "object" && !Array.isArray(existing),
      `${pkg.name}: existing ${RELEASE_VERSION} registry metadata is invalid`,
    );
    invariant(
      existing.name === pkg.name,
      `${pkg.name}: existing ${RELEASE_VERSION} registry metadata name mismatch: ${String(existing.name)}`,
    );
    invariant(
      existing.version === RELEASE_VERSION,
      `${pkg.name}: existing ${RELEASE_VERSION} registry metadata version mismatch: ${String(existing.version)}`,
    );
    const dist = existing.dist;
    invariant(dist !== null && typeof dist === "object" && !Array.isArray(dist), `${pkg.name}: existing registry version is missing dist metadata`);
    invariant(
      dist.integrity === expectedIntegrity,
      `${pkg.name}: existing dist.integrity does not match the original tarball SHA-512 SRI`,
    );
    invariant(
      dist.shasum === expectedShasum,
      `${pkg.name}: existing dist.shasum does not match the original tarball SHA-1`,
    );
    invariant(
      typeof dist.tarball === "string" && isRegistryOriginUrl(dist.tarball, registry),
      `${pkg.name}: existing dist.tarball must be a URL on the configured registry origin`,
    );
    const registryBytes = await fetchRegistryTarball(dist.tarball, registry, fetchImpl);
    verifyRegistryTarballBytes({
      packageName: pkg.name,
      bytes: registryBytes,
      expectedBytes: actualBytes,
      expectedSha256: actualSha256,
      expectedIntegrity,
      expectedShasum,
    });
    const attestations = dist.attestations;
    invariant(
      isObjectRecord(attestations),
      `${pkg.name}: existing ${RELEASE_VERSION} is missing dist.attestations; cannot skip without npm provenance`,
    );
    invariant(
      isObjectRecord(attestations.provenance) &&
        attestations.provenance.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE,
      `${pkg.name}: existing dist.attestations.provenance must declare predicateType ${SLSA_PROVENANCE_PREDICATE_TYPE}`,
    );
    const provenance = await verifyNpmProvenance({
      packageName: pkg.name,
      version: RELEASE_VERSION,
      expectedSha512,
      attestationUrl: attestations.url,
      registryUrl: registry,
      fetchImpl,
      sigstoreVerifier,
      expectedIdentityUri,
      expectedIssuer,
      tufCachePath,
      now: clockNow,
      sleep,
      timeoutMs,
      initialDelayMs,
      maxDelayMs,
    });
    plan.push({
      name: pkg.name,
      version: RELEASE_VERSION,
      action: "skip",
      tarball: pkg.tarball,
      tarballPath,
      bytes: actualBytes,
      sha256: actualSha256,
      sha512: expectedSha512,
      integrity: expectedIntegrity,
      shasum: expectedShasum,
      attestationUrl: provenance.attestationUrl,
      provenancePredicate: SLSA_PROVENANCE_PREDICATE_TYPE,
    });
  }
  return plan;
}

export async function verifyPublishedPackage({
  packageName,
  expectedBytes,
  expectedSha256,
  expectedIntegrity,
  expectedShasum,
  expectedSha512,
  registryUrl = PUBLIC_REGISTRY_URL,
  fetchImpl = fetch,
  sigstoreVerifier,
  expectedIdentityUri = EXPECTED_PROVENANCE_IDENTITY_URI,
  expectedIssuer = EXPECTED_PROVENANCE_ISSUER,
  tufCachePath,
  timeoutMs = PUBLISH_VISIBILITY_TIMEOUT_MS,
  initialDelayMs = PUBLISH_VISIBILITY_INITIAL_DELAY_MS,
  maxDelayMs = PUBLISH_VISIBILITY_MAX_DELAY_MS,
  now = Date.now,
  sleep = delay,
}) {
  const registry = normalizeRegistryUrl(registryUrl);
  validateVisibilityTiming({ timeoutMs, initialDelayMs, maxDelayMs });
  const clockNow = createVisibilityClock(now);
  const deadline = clockNow() + timeoutMs;
  let nextDelayMs = initialDelayMs;
  let attempts = 0;
  let lastObservation = `${packageName}: ${RELEASE_VERSION} is not yet visible`;

  const throwVisibilityTimeout = () => {
    throw createRegistryVisibilityTimeoutError({
      packageName,
      version: RELEASE_VERSION,
      timeoutMs,
      attempts,
      lastObservation,
    });
  };

  for (;;) {
    if (deadline - clockNow() <= 0) {
      throwVisibilityTimeout();
    }
    attempts += 1;
    let pendingRetryAfterMs = null;
    try {
      const packumentResult = await fetchPackumentForVisibility({
        packageName,
        registry,
        fetchImpl,
        now: clockNow,
        deadline,
      });
      if (!packumentResult.ready) {
        lastObservation = packumentResult.reason;
        pendingRetryAfterMs = packumentResult.retryAfterMs;
      } else {
        const packument = packumentResult.packument;
        invariant(
          packument.name === undefined || packument.name === packageName,
          `${packageName}: published packument name mismatch: ${String(packument.name)}`,
        );
        const versions = packument.versions;
        invariant(
          versions !== null && typeof versions === "object" && !Array.isArray(versions),
          `${packageName}: public registry packument versions must be an object`,
        );
        if (!Object.prototype.hasOwnProperty.call(versions, RELEASE_VERSION)) {
          lastObservation = `${packageName}: ${RELEASE_VERSION} is absent from the public registry after publish`;
        } else {
          const versionEntry = versions[RELEASE_VERSION];
          invariant(
            versionEntry !== null && typeof versionEntry === "object" && !Array.isArray(versionEntry),
            `${packageName}: published version metadata is invalid`,
          );
          invariant(
            versionEntry.name === packageName,
            `${packageName}: published metadata name mismatch: ${String(versionEntry.name)}`,
          );
          invariant(
            versionEntry.version === RELEASE_VERSION,
            `${packageName}: published metadata version mismatch: ${String(versionEntry.version)}`,
          );
          invariant(
            packument["dist-tags"]?.latest === RELEASE_VERSION,
            `${packageName}: latest dist-tag must be ${RELEASE_VERSION} after publish, found ${String(packument["dist-tags"]?.latest)}`,
          );
          const dist = versionEntry.dist;
          invariant(
            dist !== null && typeof dist === "object" && !Array.isArray(dist),
            `${packageName}: published metadata is missing dist`,
          );
          invariant(dist.integrity === expectedIntegrity, `${packageName}: published dist.integrity mismatch`);
          invariant(dist.shasum === expectedShasum, `${packageName}: published dist.shasum mismatch`);
          invariant(
            typeof dist.tarball === "string" && isRegistryOriginUrl(dist.tarball, registry),
            `${packageName}: published dist.tarball must be on the configured registry origin`,
          );
          const tarballResult = await fetchRegistryTarballForVisibility({
            tarballUrl: dist.tarball,
            registry,
            fetchImpl,
            now: clockNow,
            deadline,
          });
          if (!tarballResult.ready) {
            lastObservation = `${packageName}: ${tarballResult.reason}`;
            pendingRetryAfterMs = tarballResult.retryAfterMs;
          } else {
            const registryBytes = tarballResult.bytes;
            invariant(
              registryBytes.length === expectedBytes,
              `${packageName}: published registry tarball size mismatch`,
            );
            verifyRegistryTarballBytes({
              packageName,
              bytes: registryBytes,
              expectedBytes,
              expectedSha256,
              expectedIntegrity,
              expectedShasum,
            });

            const attestations = dist.attestations;
            invariant(
              isObjectRecord(attestations),
              `${packageName}: published metadata is missing dist.attestations`,
            );
            invariant(
              isObjectRecord(attestations.provenance) &&
                attestations.provenance.predicateType === SLSA_PROVENANCE_PREDICATE_TYPE,
              `${packageName}: dist.attestations.provenance must declare predicateType ${SLSA_PROVENANCE_PREDICATE_TYPE}`,
            );
            const subjectSha512 = expectedSha512 ?? sha512Hex(registryBytes);
            const provenance = await verifyNpmProvenance({
              packageName,
              version: RELEASE_VERSION,
              expectedSha512: subjectSha512,
              attestationUrl: attestations.url,
              registryUrl: registry,
              fetchImpl,
              sigstoreVerifier,
              expectedIdentityUri,
              expectedIssuer,
              tufCachePath,
              deadline,
              now: clockNow,
              sleep,
              timeoutMs,
              initialDelayMs,
              maxDelayMs,
            });
            const verifiedAttestation = provenance.attestations[0];
            invariant(
              verifiedAttestation !== undefined,
              `${packageName}: npm SLSA provenance verification returned no subject`,
            );
            return {
              name: packageName,
              version: RELEASE_VERSION,
              integrity: expectedIntegrity,
              shasum: expectedShasum,
              tarball: dist.tarball,
              attestationUrl: provenance.attestationUrl,
              provenancePredicate: verifiedAttestation.predicateType,
              provenanceIdentity: verifiedAttestation.certificateIdentity,
              provenanceIssuer: verifiedAttestation.certificateIssuer,
            };
          }
        }
      }
    } catch (error) {
      if (error instanceof RegistryDeadlineExceededError) {
        lastObservation = error.lastObservation ?? error.message;
        throwVisibilityTimeout();
      }
      throw error;
    }

    const remainingMs = deadline - clockNow();
    if (remainingMs <= 0) {
      throwVisibilityTimeout();
    }
    const waitMs = Math.max(nextDelayMs, pendingRetryAfterMs ?? 0);
    await sleep(Math.min(waitMs, remainingMs));
    nextDelayMs = Math.min(nextDelayMs * 2, maxDelayMs);
  }
}

export function generateProvenanceSummary({
  identity = {},
  runtime = {},
  publishWorkflowRunUrl = "not provided",
  publishSourceCommit = "not provided",
  plan = [],
  results = [],
} = {}) {
  const items = Array.isArray(results) && results.length > 0 ? results : Array.isArray(plan) ? plan : [];
  const releaseId = identity.releaseId ?? EXPECTED_RELEASE_ID;
  const releaseTag = identity.releaseTag ?? EXPECTED_RELEASE_TAG;
  const tagObjectSha = identity.tagObjectSha ?? EXPECTED_TAG_OBJECT_SHA;
  const sourceCommit = identity.sourceCommit ?? EXPECTED_RELEASE_COMMIT;
  const originalBuildRunId = identity.originalBuildRunId ?? ORIGINAL_BUILD_RUN_ID;
  const releaseUrl = `https://github.com/${EXPECTED_REPOSITORY}/releases/tag/${EXPECTED_RELEASE_TAG}`;
  const originalRunUrl = `https://github.com/${EXPECTED_REPOSITORY}/actions/runs/${ORIGINAL_BUILD_RUN_ID}`;
  const nodeVersion = runtime.nodeVersion ?? "unknown";
  const npmVersion = runtime.npmVersion ?? "unknown";
  const rows =
    items.length === 0
      ? ["| (no package results) | - | - | - |"]
      : items.map((item) => {
          const action = item.status ?? item.action ?? "unknown";
          const provenance =
            typeof item.attestationUrl === "string" && item.attestationUrl.length > 0
              ? `[npm attestation](${item.attestationUrl})`
              : "not available in registry metadata";
          return `| \`${item.name}\` | ${action} | \`${item.sha256}\` | ${provenance} |`;
        });

  return [
    "# ChangeImpact v1.0.0 existing release asset publication",
    "",
    `> ${PROVENANCE_DISTINCTION_STATEMENT}`,
    "",
    "## Immutable release identity",
    "",
    `- Repository: \`${EXPECTED_REPOSITORY}\``,
    `- Original GitHub Release: [\`${releaseId}\`](${releaseUrl}) (tag \`${releaseTag}\`)`,
    `- Annotated tag object: \`${tagObjectSha}\``,
    `- Original source commit: \`${sourceCommit}\``,
    `- Original build workflow run: [\`${originalBuildRunId}\`](${originalRunUrl})`,
    `- Publishing workflow run: ${publishWorkflowRunUrl}`,
    `- Publishing main commit: \`${publishSourceCommit}\``,
    `- Verified runtime: Node \`${nodeVersion}\`, npm \`${npmVersion}\``,
    "",
    "## Packages (CLI_CLOSURE dependency order)",
    "",
    "| Package | Action | Tarball SHA-256 | npm provenance |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "## Original build provenance vs npm publication provenance",
    "",
    `- **Original build provenance:** the GitHub artifact attestation from the original tag build (workflow run \`${originalBuildRunId}\`) establishes that the release assets were built from tag \`${releaseTag}\` at commit \`${sourceCommit}\`. The original build origin is established by this GitHub artifact attestation for release v1.0.0.`,
    "- **npm publication provenance:** the npm attestations linked above are generated by this separate manual publication workflow execution. They identify the publication workflow run and main commit, not the original tag build. The script cryptographically verifies each SLSA provenance bundle with the official Sigstore verifier bundled with npm 11.21.3 (`sigstore@4.1.1` / `@sigstore/verify@3.1.1`): DSSE signature, Sigstore TUF certificate chain, Fulcio issuer, exact GitHub Actions workflow identity, transparency-log inclusion/proof, and in-toto subject package/digest binding.",
    `- ${PROVENANCE_DISTINCTION_STATEMENT}`,
    "",
    "## Verification commands",
    "",
    "```sh",
    "npm audit signatures",
    `gh attestation verify changeimpact-cli-1.0.0.tgz --repo ${EXPECTED_REPOSITORY}`,
    "```",
    "",
    "Run `gh attestation verify` for each downloaded release asset and `npm audit signatures` against the installed packages. Both attestations are connected by the package tarball digest (SHA-256 above, and the registry tarball integrity); neither attestation replaces the other.",
    "",
  ].join("\n");
}

export async function publishExistingRelease(options = {}) {
  invariant(
    typeof options.assetsDir === "string" && options.assetsDir.length > 0,
    "assetsDir is required",
  );
  const assetsDir = path.resolve(options.assetsDir);
  const env = options.env ?? process.env;
  assertNoForbiddenTokenEnv(env);
  const processRunner = options.processRunner ?? defaultProcessRunner;
  const registryUrl = options.registryUrl ?? PUBLIC_REGISTRY_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const expectedPackageSha256 = options.expectedPackageSha256 ?? EXPECTED_PACKAGE_SHA256;
  const expectedReleaseAssets = options.expectedReleaseAssets ?? EXPECTED_RELEASE_ASSETS;
  const expectedAssetIntegrity =
    options.expectedAssetIntegrity ?? EXPECTED_RELEASE_ASSET_INTEGRITY;
  const runtimeOptions = options.runtime ?? {};
  const runtimeInfo = await verifyRuntime({
    nodeVersion: runtimeOptions.nodeVersion,
    nodeMajor: runtimeOptions.nodeMajor,
    npmVersion: runtimeOptions.npmVersion,
    processRunner,
    env,
    cwd: options.cwd ?? REPO_ROOT,
  });
  assertNoForbiddenTokenEnv(env);

  const githubClient =
    options.githubClient ??
    createGitHubClient({
      token: env.GH_TOKEN ?? env.GITHUB_TOKEN,
      fetchImpl: options.githubFetchImpl ?? fetch,
    });
  const identity = await verifyReleaseIdentity(githubClient);
  await downloadReleaseAssets({
    githubClient,
    assetsDir,
    release: { assets: identity.assets },
    expectedAssetIntegrity,
  });
  const validation = await validateExistingReleaseAssets(assetsDir, {
    expectedReleaseAssets,
    expectedPackageSha256,
    processRunner,
    env,
    cwd: options.cwd,
    verifyCliPackages: options.verifyCliPackages,
  });
  const expectedIdentityUri =
    options.expectedProvenanceIdentityUri ?? EXPECTED_PROVENANCE_IDENTITY_URI;
  const expectedIssuer =
    options.expectedProvenanceIssuer ?? EXPECTED_PROVENANCE_ISSUER;
  let sigstoreVerifier = options.sigstoreVerifier;
  let ownsSigstoreVerifier = false;
  if (sigstoreVerifier === undefined) {
    sigstoreVerifier = await createOfficialSigstoreVerifier({
      tufCachePath: options.sigstoreTufCachePath,
      identityUri: expectedIdentityUri,
      issuer: expectedIssuer,
    });
    ownsSigstoreVerifier = true;
  }
  const visibilityTimeoutMs =
    options.visibilityTimeoutMs ?? PUBLISH_VISIBILITY_TIMEOUT_MS;
  invariant(
    Number.isSafeInteger(visibilityTimeoutMs) && visibilityTimeoutMs > 0,
    "visibilityTimeoutMs must be a positive integer number of milliseconds",
  );
  const visibilityInitialDelayMs =
    options.visibilityInitialDelayMs ?? PUBLISH_VISIBILITY_INITIAL_DELAY_MS;
  invariant(
    Number.isSafeInteger(visibilityInitialDelayMs) && visibilityInitialDelayMs > 0,
    "visibilityInitialDelayMs must be a positive integer number of milliseconds",
  );
  const visibilityMaxDelayMs =
    options.visibilityMaxDelayMs ?? PUBLISH_VISIBILITY_MAX_DELAY_MS;
  invariant(
    Number.isSafeInteger(visibilityMaxDelayMs) &&
      visibilityMaxDelayMs >= visibilityInitialDelayMs,
    "visibilityMaxDelayMs must be an integer greater than or equal to visibilityInitialDelayMs",
  );
  const plan = await planRegistryPublications({
    packages: validation.packages,
    registryUrl,
    fetchImpl,
    sigstoreVerifier,
    expectedIdentityUri,
    expectedIssuer,
    tufCachePath: options.sigstoreTufCachePath,
    now: options.now,
    sleep: options.sleep,
    timeoutMs: visibilityTimeoutMs,
    initialDelayMs: visibilityInitialDelayMs,
    maxDelayMs: visibilityMaxDelayMs,
  });

  const publishEnv = createSubprocessEnv(env);
  const results = [];
  for (const item of plan) {
    if (item.action === "skip") {
      results.push({
        ...item,
        status: "skipped",
      });
      continue;
    }
    assertNoForbiddenTokenEnv(env);
    const result = normalizeProcessResult(
      await processRunner(
        "npm",
        ["publish", item.tarballPath, "--access", "public", "--tag", "latest"],
        { cwd: assetsDir, env: publishEnv, shell: false },
      ),
    );
    invariant(
      result.exitCode === 0,
      `npm publish failed for ${item.name} (exit ${result.exitCode})\n${result.stdout}${result.stderr}`,
    );
    const verified = await verifyPublishedPackage({
      packageName: item.name,
      expectedBytes: item.bytes,
      expectedSha256: item.sha256,
      expectedIntegrity: item.integrity,
      expectedShasum: item.shasum,
      expectedSha512: item.sha512,
      registryUrl,
      fetchImpl,
      sigstoreVerifier,
      expectedIdentityUri,
      expectedIssuer,
      tufCachePath: options.sigstoreTufCachePath,
      timeoutMs: visibilityTimeoutMs,
      initialDelayMs: visibilityInitialDelayMs,
      maxDelayMs: visibilityMaxDelayMs,
      now: options.now,
      sleep: options.sleep,
    });
    results.push({
      ...item,
      status: "published",
      verified: true,
      attestationUrl: verified.attestationUrl,
      provenancePredicate: verified.provenancePredicate,
      provenanceIdentity: verified.provenanceIdentity,
      provenanceIssuer: verified.provenanceIssuer,
    });
  }

  const summary = generateProvenanceSummary({
    identity,
    runtime: runtimeInfo,
    publishWorkflowRunUrl:
      options.publishWorkflowRunUrl ?? env.PUBLISH_WORKFLOW_RUN_URL ?? "not provided",
    publishSourceCommit:
      options.publishSourceCommit ?? env.PUBLISH_SOURCE_COMMIT ?? "not provided",
    plan,
    results,
  });
  if (ownsSigstoreVerifier && typeof sigstoreVerifier.cleanup === "function") {
    sigstoreVerifier.cleanup();
  }

  return {
    assetsDir,
    identity: {
      repository: identity.repository,
      releaseId: identity.releaseId,
      releaseTag: identity.releaseTag,
      tagObjectSha: identity.tagObjectSha,
      sourceCommit: identity.sourceCommit,
      originalBuildRunId: identity.originalBuildRunId,
    },
    runtime: runtimeInfo,
    manifest: validation.manifest,
    plan,
    results,
    summary,
  };
}

export function validateCliEnvironment(env = {}) {
  const requirements = [
    ["GITHUB_ACTIONS", "true"],
    ["GITHUB_EVENT_NAME", "workflow_dispatch"],
    ["GITHUB_REF", "refs/heads/main"],
    ["GITHUB_REPOSITORY", EXPECTED_REPOSITORY],
    ["NPM_TRUSTED_PUBLISHING_ENABLED", "true"],
    ["REQUESTED_RELEASE_TAG", EXPECTED_RELEASE_TAG],
    ["CONFIRM_RELEASE", EXPECTED_RELEASE_TAG],
  ];
  for (const [name, expected] of requirements) {
    invariant(
      env[name] === expected,
      `${name} must equal ${expected} (found ${String(env[name])})`,
    );
  }
  assertNoForbiddenTokenEnv(env);
  invariant(
    (typeof env.GH_TOKEN === "string" && env.GH_TOKEN.length > 0) ||
      (typeof env.GITHUB_TOKEN === "string" && env.GITHUB_TOKEN.length > 0),
    "GH_TOKEN or GITHUB_TOKEN is required for GitHub API access",
  );
  return Object.fromEntries(requirements);
}

export function parseCliArgs(argv = []) {
  let assetsDir;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--assets-dir") {
      invariant(assetsDir === undefined, "--assets-dir may only be provided once");
      assetsDir = argv[index + 1];
      index += 1;
      invariant(
        typeof assetsDir === "string" && assetsDir.length > 0,
        "--assets-dir requires a directory path",
      );
    } else if (argument.startsWith("--assets-dir=")) {
      invariant(assetsDir === undefined, "--assets-dir may only be provided once");
      assetsDir = argument.slice("--assets-dir=".length);
      invariant(assetsDir.length > 0, "--assets-dir requires a directory path");
    } else {
      throw new Error(`unknown CLI argument: ${argument}`);
    }
  }
  invariant(assetsDir !== undefined, "--assets-dir <directory> is required");
  return { assetsDir: path.resolve(assetsDir) };
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  const env = process.env;
  validateCliEnvironment(env);
  assertNoForbiddenTokenEnv(env);
  const runtimeInfo = await verifyRuntime({
    nodeVersion: process.versions.node,
    env,
  });
  const result = await publishExistingRelease({
    assetsDir: args.assetsDir,
    env,
    runtime: runtimeInfo,
    visibilityTimeoutMs: parseVisibilityTimeoutMs(env.PUBLISH_VISIBILITY_TIMEOUT_MS),
  });
  const summary = result.summary.endsWith("\n") ? result.summary : `${result.summary}\n`;
  process.stdout.write(summary);
  if (typeof env.GITHUB_STEP_SUMMARY === "string" && env.GITHUB_STEP_SUMMARY.length > 0) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, summary, "utf8");
  }
}

const invokedPath =
  typeof process.argv[1] === "string" && process.argv[1].length > 0
    ? path.resolve(process.argv[1])
    : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`publish-existing-release: ${message}\n`);
    process.exitCode = 1;
  });
}
