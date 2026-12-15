import { analyzeManifest } from "@changeimpact/analyzer-ts";
import type {
  AnalysisArtifacts,
  ScanConfigInput,
  ScanManifest,
} from "@changeimpact/core";
import {
  buildGraphSummary,
  stringifyGraphSummary,
  type GraphSummary,
} from "@changeimpact/report";
import { scanRepository } from "@changeimpact/repo-intel";

export {
  ANALYSIS_STAGES,
  runChangeAnalysis,
  type AnalysisStage,
  type RunChangeAnalysisOptions,
  type RunChangeAnalysisResult,
} from "./change-analysis.js";
export {
  buildAnalysisReports,
  type AnalysisReports,
} from "./reports.js";
export {
  mapChangedSymbols,
  type SymbolMappingOptions,
  type SymbolMappingResult,
} from "./symbol-mapping.js";
export {
  buildEvidenceForEdges,
  buildReverseIndex,
  collectEntryPointPaths,
  computeImpact,
  selectImpactSeeds,
  traverseImpact,
  type ImpactOptions,
} from "./impact.js";
export {
  computePathChurn,
  computeTestIntelligence,
  discoverTests,
  tier2CandidatePaths,
  type TestIntelligenceOptions,
} from "./test-intelligence.js";
export {
  NOT_PROVIDED_COVERAGE,
  parseCoverage,
  type CoverageInput,
} from "./coverage.js";
export {
  computeRiskAssessments,
  RISK_MODEL_VERSION,
  severityForSymbolChange,
  type RiskOptions,
} from "./risk.js";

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
 * Phase 1 composition, moved unchanged from the CLI under ADR-023. No Git,
 * diff, impact, test, risk, or AI stage is executed here.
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
