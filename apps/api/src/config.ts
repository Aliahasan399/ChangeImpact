import { resolveServerDataDir } from "@changeimpact/server-store";

export class ApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiConfigError";
  }
}

export interface ApiConfig {
  dataDir: string;
  host: string;
  port: number;
  maxConcurrentAnalyses: number;
  corsOrigins: readonly string[];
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
  return {
    dataDir,
    host: env["CHANGEIMPACT_SERVER_HOST"] ?? "127.0.0.1",
    port: parsePort(env["CHANGEIMPACT_SERVER_PORT"]),
    maxConcurrentAnalyses,
    corsOrigins: parseOrigins(env["CHANGEIMPACT_CORS_ORIGINS"]),
    rateLimits: {
      unauthenticatedPerMinute: 60,
      perTokenPerMinute: 300,
      analysesPerMinute: 30,
    },
  };
}
