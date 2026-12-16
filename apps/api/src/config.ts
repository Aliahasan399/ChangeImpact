import { join } from "node:path";
import {
  consentIdentityFor,
  resolveAiEnvSettings,
  resolveProviderSettings,
  type AiEnvSettings,
  type ConsentIdentity,
  type ResolvedProviderSettings,
} from "@changeimpact/ai";
import {
  GitHubIntegrationError,
  resolveGitHubDeploymentConfig,
  type GitHubDeploymentConfig,
} from "@changeimpact/github";
import { resolveServerDataDir } from "@changeimpact/server-store";

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiConfigError";
  }
}

/**
 * Server-side AI state (ADR-033 P6-6): resolved once from server env at
 * startup, disabled by default. Provider identity (kind/baseUrl/model)
 * comes only from server env — never from requests. The API key stays in
 * memory here and is never serialized into responses.
 */
export interface ApiAiConfig {
  featuresEnabled: boolean;
  workspaceAllowed: boolean;
  /** True when a consent identity is derivable and remote auth exists. */
  configured: boolean;
  consentDir: string;
  identity: ConsentIdentity | null;
  resolved: ResolvedProviderSettings | null;
  envSettings: AiEnvSettings | null;
  /** Captured env source for per-request re-resolution (R-J). */
  sourceEnv: NodeJS.ProcessEnv;
  sourceDataDir: string;
}

export interface ApiConfig {
  dataDir: string;
  /**
   * Storage adapter selection (ADR-035 R-A). Optional in the type so
   * hand-built test fixtures keep compiling; undefined means `file`.
   * `loadApiConfig` always sets it explicitly.
   */
  storage?: "file" | "postgres";
  /** Required when storage is `postgres`; never serialized anywhere. */
  databaseUrl?: string;
  /** Redis for the outbox relay in postgres mode (ADR-035 R-D). */
  redisUrl?: string;
  /** Optional bearer protecting /metrics when published (A11). */
  metricsToken?: string;
  host: string;
  port: number;
  maxConcurrentAnalyses: number;
  corsOrigins: readonly string[];
  ai: ApiAiConfig;
  /**
   * GitHub webhook deployment (ADR-034 R-I): present only when
   * CHANGEIMPACT_GITHUB_WEBHOOK_SECRET is set (explicit opt-in).
   * The webhook route is not registered otherwise.
   */
  github: GitHubDeploymentConfig | undefined;
  /** Fixed-window rate limits per minute (ADR-033 R-L). */
  rateLimits: {
    unauthenticatedPerMinute: number;
    perTokenPerMinute: number;
    analysesPerMinute: number;
  };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.length === 0) return 3100;
  if (!/^\d+$/u.test(raw)) {
    throw new ApiConfigError("CHANGEIMPACT_SERVER_PORT must be an integer.");
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ApiConfigError("CHANGEIMPACT_SERVER_PORT is out of range.");
  }
  return port;
}

function parseOrigins(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return ["http://localhost:3000", "http://127.0.0.1:3000"];
  }
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

/**
 * Resolve server AI settings. Invalid AI env fails closed to
 * disabled/unconfigured instead of preventing API startup; the non-AI API
 * surface stays available. Consent store lives in a dedicated server-dir
 * subdirectory (never a repository working tree by construction).
 */
export function resolveServerAi(
  env: NodeJS.ProcessEnv,
  dataDir: string,
): ApiAiConfig {
  const consentDir = join(dataDir, "ai");
  const base: ApiAiConfig = {
    featuresEnabled: false,
    workspaceAllowed: false,
    configured: false,
    consentDir,
    identity: null,
    resolved: null,
    envSettings: null,
    sourceEnv: env,
    sourceDataDir: dataDir,
  };
  try {
    const envSettings = resolveAiEnvSettings({
      ...env,
      CHANGEIMPACT_CONFIG_DIR: consentDir,
    });
    const resolved = resolveProviderSettings({}, envSettings);
    let identity: ConsentIdentity | null = null;
    try {
      identity = consentIdentityFor(resolved);
    } catch {
      identity = null;
    }
    const configured =
      identity !== null &&
      (identity.providerKind !== "remote" ||
        envSettings.apiKey !== undefined);
    return {
      featuresEnabled: envSettings.enabled,
      workspaceAllowed: envSettings.workspaceAllowed,
      configured,
      consentDir,
      identity,
      resolved,
      envSettings,
      sourceEnv: env,
      sourceDataDir: dataDir,
    };
  } catch {
    return base;
  }
}

/** Load API config from env. Loopback bind is the default (ADR-033 §3). */
export function loadApiConfig(
  env: NodeJS.ProcessEnv = process.env,
): ApiConfig {
  let dataDir: string;
  try {
    dataDir = resolveServerDataDir(env);
  } catch (error) {
    throw new ApiConfigError(
      error instanceof Error ? error.message : "Server data directory is invalid.",
    );
  }
  const concurrentRaw = env["CHANGEIMPACT_SERVER_MAX_CONCURRENT_ANALYSES"];
  let maxConcurrentAnalyses = 1;
  if (concurrentRaw !== undefined && concurrentRaw.length > 0) {
    if (!/^\d+$/u.test(concurrentRaw)) {
      throw new ApiConfigError(
        "CHANGEIMPACT_SERVER_MAX_CONCURRENT_ANALYSES must be an integer 1..4.",
      );
    }
    maxConcurrentAnalyses = Number(concurrentRaw);
    if (maxConcurrentAnalyses < 1 || maxConcurrentAnalyses > 4) {
      throw new ApiConfigError(
        "CHANGEIMPACT_SERVER_MAX_CONCURRENT_ANALYSES must be between 1 and 4.",
      );
    }
  }
  const ai = resolveServerAi(env, dataDir);
  let github: GitHubDeploymentConfig | undefined;
  try {
    github = resolveGitHubDeploymentConfig(env);
  } catch (error) {
    if (error instanceof GitHubIntegrationError) {
      throw new ApiConfigError(error.message);
    }
    throw error;
  }
  const storageRaw = env["CHANGEIMPACT_STORAGE"] ?? "";
  let storage: "file" | "postgres";
  if (storageRaw.length === 0 || storageRaw === "file") {
    storage = "file";
  } else if (storageRaw === "postgres") {
    storage = "postgres";
  } else {
    throw new ApiConfigError(
      "CHANGEIMPACT_STORAGE must be \"file\" or \"postgres\".",
    );
  }
  const databaseUrl = env["DATABASE_URL"];
  if (
    storage === "postgres" &&
    (databaseUrl === undefined || databaseUrl.trim().length === 0)
  ) {
    throw new ApiConfigError(
      "DATABASE_URL is required when CHANGEIMPACT_STORAGE=postgres.",
    );
  }
  return {
    dataDir,
    storage,
    ...(storage === "postgres" && databaseUrl !== undefined
      ? { databaseUrl }
      : {}),
    redisUrl:
      env["CHANGEIMPACT_REDIS_URL"] !== undefined &&
      env["CHANGEIMPACT_REDIS_URL"].trim().length > 0
        ? env["CHANGEIMPACT_REDIS_URL"]
        : "redis://127.0.0.1:6379",
    ...(env["CHANGEIMPACT_METRICS_TOKEN"] !== undefined &&
    env["CHANGEIMPACT_METRICS_TOKEN"].trim().length > 0
      ? { metricsToken: env["CHANGEIMPACT_METRICS_TOKEN"] }
      : {}),
    host: env["CHANGEIMPACT_SERVER_HOST"] ?? "127.0.0.1",
    port: parsePort(env["CHANGEIMPACT_SERVER_PORT"]),
    maxConcurrentAnalyses,
    corsOrigins: parseOrigins(env["CHANGEIMPACT_CORS_ORIGINS"]),
    ai,
    github,
    rateLimits: {
      unauthenticatedPerMinute: 60,
      perTokenPerMinute: 300,
      analysesPerMinute: 30,
    },
  };
}
