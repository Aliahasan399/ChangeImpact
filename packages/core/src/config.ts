import { z } from "zod";
import { COMPARISON_MODES } from "./types.js";

const MiB = 1024 * 1024;

export const ScanConfigSchema = z.strictObject({
  maxFiles: z.number().int().min(1).max(1_000_000).default(20_000),
  maxDirectories: z.number().int().min(1).max(1_000_000).default(50_000),
  maxEntries: z.number().int().min(1).max(10_000_000).default(200_000),
  maxFileBytes: z.number().int().min(1).max(1024 * MiB).default(2 * MiB),
  maxTotalBytes: z.number().int().min(1).max(10_000 * MiB).default(500 * MiB),
  maxDepth: z.number().int().min(1).max(256).default(32),
  maxGaps: z.number().int().min(1).max(100_000).default(500),
  exclude: z.array(z.string().min(1)).max(1_000).default([]),
  // Phase 7 (ADR-034 R-C): root-relative POSIX picomatch scope patterns.
  // Non-empty include restricts scannable files; drops are gapped.
  include: z.array(z.string().min(1)).max(1_000).default([]),
});

export type ScanConfig = z.infer<typeof ScanConfigSchema>;
export type ScanConfigInput = z.input<typeof ScanConfigSchema>;

export function resolveScanConfig(
  input: ScanConfigInput = {},
): ScanConfig {
  return ScanConfigSchema.parse(input);
}

/** Phase 2 Git configuration (ADR-029). */
export const GitConfigSchema = z.strictObject({
  comparison: z.enum(COMPARISON_MODES).default("merge-base"),
  includeUntracked: z.boolean().default(false),
  exclude: z.array(z.string().min(1)).max(1_000).default([]),
  commandTimeoutMs: z.number().int().min(1).max(300_000).default(30_000),
  maxOutputBytes: z
    .number()
    .int()
    .min(1)
    .max(256 * MiB)
    .default(64 * MiB),
  maxPatchBytes: z
    .number()
    .int()
    .min(1)
    .max(128 * MiB)
    .default(32 * MiB),
  maxChangedFiles: z.number().int().min(1).max(50_000).default(5_000),
  maxHunks: z.number().int().min(1).max(500_000).default(50_000),
  maxHunkLines: z.number().int().min(1).max(1_000_000).default(100_000),
  maxBlobBytes: z.number().int().min(1).max(1024 * MiB).default(2 * MiB),
  // ADR-030 §12 aggregate hard-failure budget (512 MiB default, 4 GiB hard
  // maximum). Excluded from EffectiveLimits/analysisId (ADR-025): exceeding
  // it fails the run, it never changes a successful report's contents.
  maxTotalBlobBytes: z.number().int().min(1).max(4 * 1024 * MiB).default(512 * MiB),
  maxSymbolMatchesPerHunk: z.number().int().min(1).max(256).default(16),
  maxRenameCandidates: z.number().int().min(1).max(64).default(8),
  renameThreshold: z.number().int().min(1).max(100).default(50),
  copyThreshold: z.number().int().min(1).max(100).default(80),
  detectCopies: z.boolean().default(false),
  worktreeConsistencyRetries: z.number().int().min(0).max(3).default(1),
  rawPathBytes: z.number().int().min(1).max(8_192).default(4_096),
});

export type GitConfig = z.infer<typeof GitConfigSchema>;
export type GitConfigInput = z.input<typeof GitConfigSchema>;

export function resolveGitConfig(input: GitConfigInput = {}): GitConfig {
  return GitConfigSchema.parse(input);
}
