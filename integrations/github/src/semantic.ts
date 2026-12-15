import { createHash } from "node:crypto";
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
  /** Resolved scan config (plain JSON object from server defaults). */
  scanConfig: Record<string, unknown>;
  policyVersion: typeof GITHUB_POLICY_VERSION;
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
