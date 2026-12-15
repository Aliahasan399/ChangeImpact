import { readFileSync } from "node:fs";
import { GitHubIntegrationError } from "./errors.js";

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
}

function configError(message: string): GitHubIntegrationError {
  return new GitHubIntegrationError("github_config_invalid", message);
}

export function resolveGitHubAppConfig(
  env: NodeJS.ProcessEnv,
): GitHubAppConfig | undefined {
  const secret = env["CHANGEIMPACT_GITHUB_WEBHOOK_SECRET"];
  if (secret === undefined || secret.length === 0) return undefined;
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
    try {
      privateKeyPem = readFileSync(keyPath, "utf8");
    } catch {
      throw configError(
        "GitHub App private key file could not be read.",
      );
    }
  }
  if (privateKeyPem === undefined || !privateKeyPem.includes("PRIVATE KEY")) {
    throw configError(
      "GitHub webhook mode requires a GitHub App private key via CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY or CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY_PATH.",
    );
  }
  return { appId, privateKeyPem, webhookSecret: secret };
}

export function resolveGitHubDeploymentConfig(
  env: NodeJS.ProcessEnv,
): { app: GitHubAppConfig; failOn: GitHubFailOn; prCommentMaxFindings: number; publicBaseUrl: string | undefined } | undefined {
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
    const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
    if (
      url.protocol !== "https:" ||
      loopback.has(url.hostname) ||
      url.username.length > 0 ||
      url.password.length > 0
    ) {
      throw configError(
        "CHANGEIMPACT_PUBLIC_BASE_URL must be a non-loopback HTTPS URL without credentials.",
      );
    }
    publicBaseUrl = url.origin;
  }
  return { app, failOn, prCommentMaxFindings, publicBaseUrl };
}
