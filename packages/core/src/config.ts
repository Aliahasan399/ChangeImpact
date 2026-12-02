import { z } from "zod";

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
});

export type ScanConfig = z.infer<typeof ScanConfigSchema>;
export type ScanConfigInput = z.input<typeof ScanConfigSchema>;

export function resolveScanConfig(
  input: ScanConfigInput = {},
): ScanConfig {
  return ScanConfigSchema.parse(input);
}
