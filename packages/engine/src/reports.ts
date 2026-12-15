import { evidenceId } from "@changeimpact/core";
import {
  buildChangeReport,
  buildImpactReport,
  type ChangeReport,
  type ImpactReportV11,
} from "@changeimpact/report";
import type { RunChangeAnalysisResult } from "./change-analysis.js";
import { buildEvidenceForEdges } from "./impact.js";

export interface AnalysisReports {
  readonly changeReport: ChangeReport;
  readonly impactReport: ImpactReportV11;
}

/**
 * Shared report composition (ADR-033 R-L): the single implementation used
 * by CLI `analyze` and the API, including risk-factor edge-evidence
 * resolution, so the two surfaces can never drift.
 */
export function buildAnalysisReports(
  result: RunChangeAnalysisResult,
): AnalysisReports {
  const referencedEvidenceIds = new Set<string>();
  for (const assessment of result.riskAssessments) {
    for (const factor of assessment.factors) {
      for (const id of factor.evidenceIds) referencedEvidenceIds.add(id);
    }
  }
  const additionalEvidence = buildEvidenceForEdges(
    result.headArtifacts.edges.filter((edge) =>
      referencedEvidenceIds.has(evidenceId(edge.id)),
    ),
    result.headArtifacts,
  );

  const impactReport = buildImpactReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
    impact: result.impact,
    testIntelligence: result.testIntelligence,
    riskAssessments: result.riskAssessments,
    coverage: result.coverage,
    additionalEvidence,
  });
  const changeReport = buildChangeReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
  });
  return { changeReport, impactReport };
}
