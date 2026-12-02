import { analyzeManifest } from "@changeimpact/analyzer-ts";
import type { AnalysisArtifacts, ScanConfigInput, ScanManifest } from "@changeimpact/core";
import {
  buildGraphSummary,
  stringifyGraphSummary,
  type GraphSummary,
} from "@changeimpact/report";
import { scanRepository } from "@changeimpact/repo-intel";

export interface RunScanOptions extends ScanConfigInput {
  root: string;
}

export interface RunScanResult {
  report: GraphSummary;
  json: string;
  manifest: ScanManifest;
  artifacts: AnalysisArtifacts;
}

/**
 * Phase 1 composition root (ADR-020). No Git, diff, impact, test
 * recommendation, or risk stage is executed here.
 */
export async function runScan(
  options: RunScanOptions,
): Promise<RunScanResult> {
  const { root, ...configInput } = options;
  const manifest = await scanRepository(root, configInput);
  const artifacts = await analyzeManifest(manifest);
  const report = buildGraphSummary(manifest, artifacts);
  return {
    report,
    json: stringifyGraphSummary(report),
    manifest,
    artifacts,
  };
}
