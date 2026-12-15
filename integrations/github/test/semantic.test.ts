import { resolveScanConfig } from "@changeimpact/core";
import { describe, expect, it } from "vitest";
import {
  computeConfigDigest,
  computeSemanticKey,
  GITHUB_POLICY_VERSION,
  type EffectiveGitHubConfig,
} from "../src/semantic.js";

const CONFIG: EffectiveGitHubConfig = {
  failOn: "high",
  prCommentMaxFindings: 10,
  scanConfig: resolveScanConfig({}),
  policyVersion: GITHUB_POLICY_VERSION,
};

describe("semantic identity", () => {
  it("is deterministic and sensitive to config/head/base changes", () => {
    const digest = computeConfigDigest(CONFIG);
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(computeConfigDigest(CONFIG)).toBe(digest);
    expect(
      computeConfigDigest({ ...CONFIG, failOn: "critical" }),
    ).not.toBe(digest);
    expect(
      computeConfigDigest({ ...CONFIG, scanConfig: resolveScanConfig({ maxFiles: 5 }) }),
    ).not.toBe(digest);

    const base = {
      installationId: 77,
      repositoryId: 111,
      pullNumber: 12,
      headSha: "b".repeat(40),
      baseSha: "a".repeat(40),
      configDigest: digest,
    };
    const key = computeSemanticKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(computeSemanticKey(base)).toBe(key);
    expect(
      computeSemanticKey({ ...base, headSha: "c".repeat(40) }),
    ).not.toBe(key);
    expect(computeSemanticKey({ ...base, baseSha: "d".repeat(40) })).not.toBe(key);
    expect(computeSemanticKey({ ...base, pullNumber: 13 })).not.toBe(key);
  });
});
