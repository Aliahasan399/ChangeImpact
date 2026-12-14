import { describe, expect, it } from "vitest";
import {
  assertFeatureGates,
  consentIdentityFor,
  normalizeApiKey,
  resolveAiEnvSettings,
  resolveProviderSettings,
} from "../src/index.js";

const BASE_ENV: NodeJS.ProcessEnv = {
  CHANGEIMPACT_CONFIG_DIR: "/tmp/changeimpact-test-cfg",
};

describe("resolveAiEnvSettings — defaults off", () => {
  it("everything disabled/unset by default", () => {
    const settings = resolveAiEnvSettings({ ...BASE_ENV });
    expect(settings.enabled).toBe(false);
    expect(settings.workspaceAllowed).toBe(false);
    expect(settings.providerKind).toBeUndefined();
    expect(settings.timeoutMs).toBeUndefined();
    expect(settings.configDir).toBe("/tmp/changeimpact-test-cfg");
  });
  it("explicit opt-ins only", () => {
    const settings = resolveAiEnvSettings({
      ...BASE_ENV,
      CHANGEIMPACT_AI_ENABLED: "1",
      CHANGEIMPACT_AI_WORKSPACE_POLICY: "allow",
      CHANGEIMPACT_AI_PROVIDER_KIND: "local",
      CHANGEIMPACT_AI_BASE_URL: "http://127.0.0.1:11434",
      CHANGEIMPACT_AI_MODEL: "m1",
      CHANGEIMPACT_AI_TIMEOUT_MS: "45000",
      CHANGEIMPACT_AI_MAX_PAYLOAD_BYTES: "32768",
    });
    expect(settings.enabled).toBe(true);
    expect(settings.workspaceAllowed).toBe(true);
    expect(settings.providerKind).toBe("local");
    expect(settings.timeoutMs).toBe(45000);
    expect(settings.maxPayloadBytes).toBe(32768);
  });
  it("invalid kind and out-of-range numbers fail as config", () => {
    expect(() =>
      resolveAiEnvSettings({ ...BASE_ENV, CHANGEIMPACT_AI_PROVIDER_KIND: "cloud" }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    expect(() =>
      resolveAiEnvSettings({ ...BASE_ENV, CHANGEIMPACT_AI_TIMEOUT_MS: "10" }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    expect(() =>
      resolveAiEnvSettings({ ...BASE_ENV, CHANGEIMPACT_AI_TIMEOUT_MS: "soon" }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("strict decimal numerics only (LOW)", () => {
    for (const bad of ["0x3e8", "1e3", " 1000", "1000.0", "-5"]) {
      expect(
        () =>
          resolveAiEnvSettings({ ...BASE_ENV, CHANGEIMPACT_AI_TIMEOUT_MS: bad }),
        bad,
      ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    }
  });
  it("flag-overridden fields skip invalid env values (M4)", () => {
    const settings = resolveAiEnvSettings(
      {
        ...BASE_ENV,
        CHANGEIMPACT_AI_PROVIDER_KIND: "cloud",
        CHANGEIMPACT_AI_MAX_PAYLOAD_BYTES: "soon",
      },
      "linux",
      new Set(["providerKind", "maxPayloadBytes"]),
    );
    expect(settings.providerKind).toBeUndefined();
    expect(settings.maxPayloadBytes).toBeUndefined();
  });
  it("empty API key env normalizes to absent", () => {
    expect(normalizeApiKey("")).toBeUndefined();
    expect(normalizeApiKey(undefined)).toBeUndefined();
    expect(normalizeApiKey("sk-x")).toBe("sk-x");
    const settings = resolveAiEnvSettings({
      ...BASE_ENV,
      CHANGEIMPACT_AI_API_KEY: "",
    });
    expect(settings.apiKey).toBeUndefined();
  });
});

describe("assertFeatureGates", () => {
  it("distinguishes feature-disabled from workspace-denied", () => {
    expect(() =>
      assertFeatureGates(resolveAiEnvSettings({ ...BASE_ENV })),
    ).toThrowError(
      expect.objectContaining({
        code: "E_AI_DISABLED",
        details: { reason: "feature-disabled" },
      }),
    );
    expect(() =>
      assertFeatureGates(
        resolveAiEnvSettings({ ...BASE_ENV, CHANGEIMPACT_AI_ENABLED: "1" }),
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "E_AI_DISABLED",
        details: { reason: "workspace-denied" },
      }),
    );
    expect(() =>
      assertFeatureGates(
        resolveAiEnvSettings({
          ...BASE_ENV,
          CHANGEIMPACT_AI_ENABLED: "1",
          CHANGEIMPACT_AI_WORKSPACE_POLICY: "allow",
        }),
      ),
    ).not.toThrow();
  });
});

describe("resolveProviderSettings precedence (flag > env > default)", () => {
  it("applies defaults, then env, then flags", () => {
    const envSettings = resolveAiEnvSettings({
      ...BASE_ENV,
      CHANGEIMPACT_AI_PROVIDER_KIND: "remote",
      CHANGEIMPACT_AI_TIMEOUT_MS: "1111",
    });
    const defaults = resolveProviderSettings({}, envSettings);
    expect(defaults.providerKind).toBe("remote");
    expect(defaults.timeoutMs).toBe(1111);
    expect(defaults.maxPayloadBytes).toBe(16384);
    expect(defaults.maxResponseBytes).toBe(1024 * 1024);
    const flagged = resolveProviderSettings(
      { providerKind: "local", timeoutMs: 2222, maxPayloadBytes: 2048 },
      envSettings,
    );
    expect(flagged.providerKind).toBe("local");
    expect(flagged.timeoutMs).toBe(2222);
    expect(flagged.maxPayloadBytes).toBe(2048);
  });
});

describe("consentIdentityFor", () => {
  it("requires kind, baseUrl, and model (no silent defaults)", () => {
    expect(() =>
      consentIdentityFor({
        timeoutMs: 30000,
        maxResponseBytes: 1024 * 1024,
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("derives providerId and normalized endpointIdentity", () => {
    const identity = consentIdentityFor({
      providerKind: "local",
      baseUrl: "http://127.0.0.1:11434/v1/",
      model: "m1",
      timeoutMs: 30000,
      maxResponseBytes: 1024 * 1024,
      maxPayloadBytes: 16384,
    });
    expect(identity).toEqual({
      providerKind: "local",
      providerId: "openai-compatible:local",
      endpointIdentity: "http://127.0.0.1:11434/v1",
      modelId: "m1",
    });
  });
  it("surfaces endpoint policy failures typed", () => {
    expect(() =>
      consentIdentityFor({
        providerKind: "remote",
        baseUrl: "http://api.example.com",
        model: "m",
        timeoutMs: 30000,
        maxResponseBytes: 1024 * 1024,
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_ENDPOINT_REJECTED" }));
  });
});
