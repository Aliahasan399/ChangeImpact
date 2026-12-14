import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  HARD_MAX_PAYLOAD_BYTES,
  resolveConfigDir,
} from "./consent.js";
import {
  endpointIdentityFor,
  parseEndpointUrl,
  type ProviderKind,
} from "./endpoint.js";
import { aiError } from "./errors.js";
import { providerIdFor } from "./provider.js";

/**
 * Environment-derived AI settings (ADR-032 R-D). All defaults are off:
 * feature enable and workspace allow are independent explicit opt-ins.
 */
export interface AiEnvSettings {
  enabled: boolean;
  workspaceAllowed: boolean;
  providerKind?: ProviderKind;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxPayloadBytes?: number;
  /** Runtime-only credential; "" and unset both normalize to undefined. */
  apiKey?: string;
  configDir: string;
}

function parseBoundedInt(
  raw: string | undefined,
  min: number,
  max: number,
  label: string,
): number | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  // Strict decimal only (LOW): no hex/floats/whitespace via Number().
  if (!/^\d+$/u.test(raw)) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      `AI setting ${label} is out of range.`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      `AI setting ${label} is out of range.`,
    );
  }
  return value;
}

/** Normalize an env/flag API key: empty means absent (P5-1 review residual). */
export function normalizeApiKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  return raw;
}

/** Env fields a CLI flag already supplies; invalid env values are skipped. */
export type AiEnvField =
  | "providerKind"
  | "timeoutMs"
  | "maxResponseBytes"
  | "maxPayloadBytes";

export function resolveAiEnvSettings(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  overridden: ReadonlySet<AiEnvField> = new Set(),
): AiEnvSettings {
  const kindRaw = overridden.has("providerKind")
    ? undefined
    : env["CHANGEIMPACT_AI_PROVIDER_KIND"];
  let providerKind: ProviderKind | undefined;
  if (kindRaw !== undefined && kindRaw.length > 0) {
    if (kindRaw !== "remote" && kindRaw !== "local") {
      throw aiError(
        "E_AI_PROVIDER_CONFIG",
        "CHANGEIMPACT_AI_PROVIDER_KIND must be remote or local.",
      );
    }
    providerKind = kindRaw;
  }
  const baseUrl = env["CHANGEIMPACT_AI_BASE_URL"];
  const model = env["CHANGEIMPACT_AI_MODEL"];
  // Fields overridden by a CLI flag skip env parsing entirely (M4/R-D):
  // an invalid env value cannot break a command that overrides it.
  const timeoutMs = overridden.has("timeoutMs")
    ? undefined
    : parseBoundedInt(env["CHANGEIMPACT_AI_TIMEOUT_MS"], 1000, 120_000, "timeout");
  const maxResponseBytes = overridden.has("maxResponseBytes")
    ? undefined
    : parseBoundedInt(
        env["CHANGEIMPACT_AI_MAX_RESPONSE_BYTES"],
        1024,
        4 * 1024 * 1024,
        "response cap",
      );
  const maxPayloadBytes = overridden.has("maxPayloadBytes")
    ? undefined
    : parseBoundedInt(
        env["CHANGEIMPACT_AI_MAX_PAYLOAD_BYTES"],
        1024,
        HARD_MAX_PAYLOAD_BYTES,
        "payload budget",
      );
  const apiKey = normalizeApiKey(env["CHANGEIMPACT_AI_API_KEY"]);
  return {
    enabled: env["CHANGEIMPACT_AI_ENABLED"] === "1",
    workspaceAllowed: env["CHANGEIMPACT_AI_WORKSPACE_POLICY"] === "allow",
    ...(providerKind !== undefined ? { providerKind } : {}),
    ...(baseUrl !== undefined && baseUrl.length > 0 ? { baseUrl } : {}),
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    ...(maxPayloadBytes !== undefined ? { maxPayloadBytes } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    configDir: resolveConfigDir(env, platform),
  };
}

/** Gates 1+2 (ADR-032 item 5): deployment enable, then workspace policy. */
export function assertFeatureGates(settings: AiEnvSettings): void {
  if (!settings.enabled) {
    throw aiError(
      "E_AI_DISABLED",
      "AI features are disabled (CHANGEIMPACT_AI_ENABLED is not 1).",
      { reason: "feature-disabled" },
    );
  }
  if (!settings.workspaceAllowed) {
    throw aiError(
      "E_AI_DISABLED",
      "AI features are not allowed by workspace policy.",
      { reason: "workspace-denied" },
    );
  }
}

export interface ProviderFlags {
  providerKind?: ProviderKind;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxPayloadBytes?: number;
}

export interface ResolvedProviderSettings {
  providerKind?: ProviderKind;
  baseUrl?: string;
  model?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  maxPayloadBytes: number;
}

/** Flag > env > default per field (R-D). kind/baseUrl/model have no defaults. */
export function resolveProviderSettings(
  flags: ProviderFlags,
  envSettings: AiEnvSettings,
): ResolvedProviderSettings {
  return {
    ...((flags.providerKind ?? envSettings.providerKind) !== undefined
      ? { providerKind: flags.providerKind ?? envSettings.providerKind }
      : {}),
    ...((flags.baseUrl ?? envSettings.baseUrl) !== undefined
      ? { baseUrl: flags.baseUrl ?? envSettings.baseUrl }
      : {}),
    ...((flags.model ?? envSettings.model) !== undefined
      ? { model: flags.model ?? envSettings.model }
      : {}),
    timeoutMs: flags.timeoutMs ?? envSettings.timeoutMs ?? 30_000,
    maxResponseBytes:
      flags.maxResponseBytes ?? envSettings.maxResponseBytes ?? 1024 * 1024,
    maxPayloadBytes:
      flags.maxPayloadBytes ??
      envSettings.maxPayloadBytes ??
      DEFAULT_MAX_PAYLOAD_BYTES,
  };
}

export interface ConsentIdentity {
  providerKind: ProviderKind;
  providerId: string;
  endpointIdentity: string;
  modelId: string;
}

/**
 * Derive the consent-bound identity from resolved settings. kind/baseUrl/
 * model are required here (no silent defaults, R-D); URL policy failures
 * surface typed from parseEndpointUrl.
 */
export function consentIdentityFor(
  settings: ResolvedProviderSettings,
): ConsentIdentity {
  if (
    settings.providerKind === undefined ||
    settings.baseUrl === undefined ||
    settings.model === undefined
  ) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider kind, base URL, and model must all be configured.",
    );
  }
  const url = parseEndpointUrl(settings.baseUrl, settings.providerKind);
  return {
    providerKind: settings.providerKind,
    providerId: providerIdFor(settings.providerKind),
    endpointIdentity: endpointIdentityFor(url),
    modelId: settings.model,
  };
}
