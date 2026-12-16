import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ScanConfigInput } from "@changeimpact/core";
import { GitHubIntegrationError } from "./errors.js";

const MAX_PRIVATE_KEY_BYTES = 64 * 1024;
const MIN_WEBHOOK_SECRET_LENGTH = 16;

/** Loopback + RFC1918 + link-local + unspecified host detection. */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  let host = hostname
    .toLowerCase()
    .replace(/^\[/u, "")
    .replace(/\]$/u, "")
    .replace(/\.$/u, "");
  // IPv4-mapped IPv6 loopback (::ffff:127.0.0.1) recurses as IPv4 below.
  if (host.startsWith("::ffff:")) {
    host = host.slice("::ffff:".length);
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "::"
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4 !== null) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  }
  // IPv6 ULA fc00::/7 (fc..|fd..) and link-local fe80::/10 — require
  // hextet shape so DNS names starting with "fc"/"fd" are not overblocked.
  if (/^fe[89ab][0-9a-f]:/u.test(host) || /^f[cd][0-9a-f]{2}:/u.test(host)) {
    return true;
  }
  return false;
}

/**
 * GitHub App environment configuration (ADR-034 R-I/R-N/R-O). The webhook
 * secret's presence enables webhook mode; incomplete App credentials in
 * that mode fail fast instead of degrading silently.
 */
export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
  webhookSecret: string;
}

const FAIL_ON_VALUES = ["low", "medium", "high", "critical"] as const;
export type GitHubFailOn = (typeof FAIL_ON_VALUES)[number];

export interface GitHubDeploymentConfig {
  app: GitHubAppConfig;
  failOn: GitHubFailOn;
  prCommentMaxFindings: number;
  /** Operator-set public base URL (HTTPS, non-loopback) or undefined. */
  publicBaseUrl: string | undefined;
  /** Optional operator scan-cap overrides (CHANGEIMPACT_GITHUB_SCAN_*). */
  scanConfigInput: ScanConfigInput;
}

function configError(message: string): GitHubIntegrationError {
  return new GitHubIntegrationError("github_config_invalid", message);
}

export function resolveGitHubAppConfig(
  env: NodeJS.ProcessEnv,
): GitHubAppConfig | undefined {
  const secret = env["CHANGEIMPACT_GITHUB_WEBHOOK_SECRET"];
  if (secret === undefined || secret.length === 0) return undefined;
  if (secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
    throw configError(
      "GitHub webhook secret must be at least 16 characters.",
    );
  }
  const appId = env["CHANGEIMPACT_GITHUB_APP_ID"];
  if (appId === undefined || !/^\d+$/u.test(appId)) {
    throw configError(
      "GitHub webhook mode requires CHANGEIMPACT_GITHUB_APP_ID (numeric).",
    );
  }
  const inlineKey = env["CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY"];
  const keyPath = env["CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY_PATH"];
  let privateKeyPem: string | undefined;
  if (inlineKey !== undefined && inlineKey.length > 0) {
    privateKeyPem = inlineKey.replace(/\\n/gu, "\n");
  } else if (keyPath !== undefined && keyPath.length > 0) {
    let fd: number | undefined;
    try {
      fd = openSync(keyPath, "r");
      if (fstatSync(fd).size > MAX_PRIVATE_KEY_BYTES) {
        throw new Error("too large");
      }
      const buffer = Buffer.alloc(MAX_PRIVATE_KEY_BYTES + 1);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_PRIVATE_KEY_BYTES) throw new Error("too large");
      privateKeyPem = buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
      throw configError(
        "GitHub App private key file could not be read.",
      );
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  if (privateKeyPem === undefined || !privateKeyPem.includes("PRIVATE KEY")) {
    throw configError(
      "GitHub webhook mode requires a GitHub App private key via CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY or CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY_PATH.",
    );
  }
  return { appId, privateKeyPem, webhookSecret: secret };
}

const SCAN_CAP_ENV: Array<{
  envName: string;
  field: "maxFiles" | "maxDirectories" | "maxEntries" | "maxFileBytes" | "maxTotalBytes" | "maxDepth" | "maxGaps";
  max: number;
}> = [
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_FILES", field: "maxFiles", max: 1_000_000 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_DIRECTORIES", field: "maxDirectories", max: 1_000_000 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_ENTRIES", field: "maxEntries", max: 10_000_000 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_FILE_BYTES", field: "maxFileBytes", max: 1024 * 1024 * 1024 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_TOTAL_BYTES", field: "maxTotalBytes", max: 10_000 * 1024 * 1024 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_DEPTH", field: "maxDepth", max: 256 },
  { envName: "CHANGEIMPACT_GITHUB_SCAN_MAX_GAPS", field: "maxGaps", max: 100_000 },
];

function resolveScanCaps(env: NodeJS.ProcessEnv): ScanConfigInput {
  const input: ScanConfigInput = {};
  for (const spec of SCAN_CAP_ENV) {
    const raw = env[spec.envName];
    if (raw === undefined || raw.length === 0) continue;
    if (!/^\d+$/u.test(raw)) {
      throw configError(`${spec.envName} must be a positive integer.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > spec.max) {
      throw configError(`${spec.envName} must be an integer 1..${spec.max}.`);
    }
    input[spec.field] = value;
  }
  return input;
}

export function resolveGitHubDeploymentConfig(
  env: NodeJS.ProcessEnv,
): GitHubDeploymentConfig | undefined {
  const app = resolveGitHubAppConfig(env);
  if (app === undefined) return undefined;
  const failOnRaw = env["CHANGEIMPACT_GITHUB_FAIL_ON"];
  let failOn: GitHubFailOn = "high";
  if (failOnRaw !== undefined && failOnRaw.length > 0) {
    if (!(FAIL_ON_VALUES as readonly string[]).includes(failOnRaw)) {
      throw configError(
        "CHANGEIMPACT_GITHUB_FAIL_ON must be one of low, medium, high, critical.",
      );
    }
    failOn = failOnRaw as GitHubFailOn;
  }
  let prCommentMaxFindings = 10;
  const maxRaw = env["CHANGEIMPACT_GITHUB_PR_COMMENT_MAX_FINDINGS"];
  if (maxRaw !== undefined && maxRaw.length > 0) {
    if (!/^\d+$/u.test(maxRaw)) {
      throw configError(
        "CHANGEIMPACT_GITHUB_PR_COMMENT_MAX_FINDINGS must be an integer 1..50.",
      );
    }
    prCommentMaxFindings = Number(maxRaw);
    if (
      !Number.isSafeInteger(prCommentMaxFindings) ||
      prCommentMaxFindings < 1 ||
      prCommentMaxFindings > 50
    ) {
      throw configError(
        "CHANGEIMPACT_GITHUB_PR_COMMENT_MAX_FINDINGS must be an integer 1..50.",
      );
    }
  }
  let publicBaseUrl: string | undefined;
  const publicRaw = env["CHANGEIMPACT_PUBLIC_BASE_URL"];
  if (publicRaw !== undefined && publicRaw.length > 0) {
    let url: URL;
    try {
      url = new URL(publicRaw);
    } catch {
      throw configError("CHANGEIMPACT_PUBLIC_BASE_URL must be a valid HTTPS URL.");
    }
    if (
      url.protocol !== "https:" ||
      isPrivateOrLoopbackHost(url.hostname) ||
      url.username.length > 0 ||
      url.password.length > 0
    ) {
      throw configError(
        "CHANGEIMPACT_PUBLIC_BASE_URL must be a non-loopback HTTPS URL without credentials.",
      );
    }
    publicBaseUrl = url.origin;
  }
  return {
    app,
    failOn,
    prCommentMaxFindings,
    publicBaseUrl,
    scanConfigInput: resolveScanCaps(env),
  };
}
