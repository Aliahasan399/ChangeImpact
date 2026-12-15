import { createHash } from "node:crypto";
import { resolveScanConfig, type ScanConfig, type ScanConfigInput } from "@changeimpact/core";
import { stableStringify } from "@changeimpact/report";
import type { GitHubFailOn } from "./config.js";

/**
 * Semantic PR-analysis identity (ADR-034 A5): the config digest covers
 * exactly the resolved effective config; the semantic key is then used
 * verbatim as both the Phase 6 run requestHash and idempotencyKeyHash.
 */
export const GITHUB_POLICY_VERSION = "github-policy/1" as const;

export interface EffectiveGitHubConfig {
  failOn: GitHubFailOn;
  prCommentMaxFindings: number;
  /** Fully resolved scan config (server defaults; ADR-034 A2/A5). */
  scanConfig: ScanConfig;
  policyVersion: typeof GITHUB_POLICY_VERSION;
}

/** Validate a persisted effective-config record (restart-safe reuse). */
export function coercePersistedEffectiveConfig(
  value: unknown,
): EffectiveGitHubConfig | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const failOn = record["failOn"];
  const maxFindings = record["prCommentMaxFindings"];
  const scanConfig = record["scanConfig"];
  if (
    (failOn === "low" || failOn === "medium" || failOn === "high" || failOn === "critical") &&
    typeof maxFindings === "number" &&
    Number.isSafeInteger(maxFindings) &&
    maxFindings >= 1 &&
    maxFindings <= 50 &&
    scanConfig !== null &&
    typeof scanConfig === "object" &&
    !Array.isArray(scanConfig) &&
    record["policyVersion"] === GITHUB_POLICY_VERSION
  ) {
    try {
      return {
        failOn,
        prCommentMaxFindings: maxFindings,
        scanConfig: resolveScanConfig(scanConfig as ScanConfigInput),
        policyVersion: GITHUB_POLICY_VERSION,
      };
    } catch {
      return null;
    }
  }
  return null;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeConfigDigest(config: EffectiveGitHubConfig): string {
  return sha256Hex(
    stableStringify({
      failOn: config.failOn,
      prCommentMaxFindings: config.prCommentMaxFindings,
      scanConfig: config.scanConfig,
      policyVersion: config.policyVersion,
    }),
  );
}

export interface SemanticKeyInput {
  installationId: number;
  repositoryId: number;
  pullNumber: number;
  headSha: string;
  baseSha: string;
  configDigest: string;
}

export function computeSemanticKey(input: SemanticKeyInput): string {
  return sha256Hex(
    stableStringify([
      input.installationId,
      input.repositoryId,
      input.pullNumber,
      input.headSha,
      input.baseSha,
      input.configDigest,
    ]),
  );
}
