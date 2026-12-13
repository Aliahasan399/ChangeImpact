import {
  CERTAINTIES,
  COMPARISON_MODES,
  COVERAGE_STATES,
  EVIDENCE_KINDS,
  IMPACT_CLASSIFICATIONS,
  IMPACT_TARGET_TYPES,
  RISK_BANDS,
  RISK_FACTOR_IDS,
  TEST_FRAMEWORKS,
  TEST_GAP_REASONS,
  TEST_RECOMMENDATION_BASES,
} from "@changeimpact/core";
import { z } from "zod";
import { GapSchema } from "./schema.js";

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;

const ImpactToolSchema = z.strictObject({
  name: z.literal("changeimpact"),
  version: z.string().min(1),
  phase: z.literal("impact-analysis"),
});

const EffectiveLimitsSchema = z.strictObject({
  maxFileBytes: z.number().int().positive(),
  maxBlobBytes: z.number().int().positive(),
  maxGaps: z.number().int().positive(),
  maxSymbolMatchesPerHunk: z.number().int().positive(),
  maxRenameCandidates: z.number().int().positive(),
});

const ImpactScanBase = {
  analysisId: z.string().regex(HEX64),
  baseSnapshotId: z.string().regex(HEX64),
  headSnapshotId: z.string().regex(HEX64),
  repositoryId: z.string().regex(HEX64),
  baseOid: z.string().regex(HEX40).optional(),
  headOid: z.string().regex(HEX40).optional(),
  gitVersion: z.string().min(1),
  comparison: z.enum(COMPARISON_MODES),
  fileChangeCount: z.number().int().nonnegative(),
  symbolChangeCount: z.number().int().nonnegative(),
  findingCount: z.number().int().nonnegative(),
  evidenceCount: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  seedCount: z.number().int().nonnegative(),
  visitedNodes: z.number().int().nonnegative(),
  partial: z.boolean(),
  effectiveLimits: EffectiveLimitsSchema,
};

const ImpactScanSchemaV10 = z.strictObject({ ...ImpactScanBase });

const ImpactScanSchemaV11 = z.strictObject({
  ...ImpactScanBase,
  recommendationCount: z.number().int().nonnegative(),
  testGapCount: z.number().int().nonnegative(),
  riskAssessmentCount: z.number().int().nonnegative(),
  riskModelVersion: z.string().min(1),
  riskModelMode: z.enum(["full", "reduced", "none"]),
  coverageStatus: z.enum(["not-provided", "valid", "partially-mapped"]),
});

const ImpactFindingSchema = z.strictObject({
  id: z.string().min(1),
  targetType: z.enum(IMPACT_TARGET_TYPES),
  targetId: z.string().min(1),
  targetPath: z.string().min(1),
  classification: z.enum(IMPACT_CLASSIFICATIONS),
  depth: z.number().int().positive(),
  certainty: z.enum(CERTAINTIES),
  confidence: z.number().min(0).max(1),
  seedId: z.string().min(1),
  evidencePath: z.array(z.string().min(1)).min(1),
  evidenceRefs: z.array(z.string().min(1)).min(1),
});

const ImpactEvidenceSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(EVIDENCE_KINDS),
  filePath: z.string().min(1),
  edgeId: z.string().min(1),
  certainty: z.enum(CERTAINTIES),
  confidence: z.number().min(0).max(1),
  spanStart: z.number().int().nonnegative().optional(),
  spanEnd: z.number().int().nonnegative().optional(),
  specifier: z.string().min(1).optional(),
});

const RawPathSchema = z.strictObject({
  display: z.string().min(1),
  rawBase64: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),
  rawDigest: z.string().regex(HEX64),
});

const TestInventorySchema = z.strictObject({
  fileId: z.string().min(1),
  path: z.string().min(1),
  rawPath: RawPathSchema.optional(),
  framework: z.enum(TEST_FRAMEWORKS),
  detectionReasons: z.array(z.string().min(1)),
  declarations: z.array(z.string()),
});

const RecommendationSchema = z.strictObject({
  id: z.string().min(1),
  findingId: z.string().min(1),
  targetType: z.enum(IMPACT_TARGET_TYPES),
  targetId: z.string().min(1),
  targetPath: z.string().min(1),
  testFileId: z.string().min(1),
  testPath: z.string().min(1),
  tier: z.union([z.literal(1), z.literal(2), z.literal(4)]),
  certainty: z.enum(CERTAINTIES),
  confidence: z.number().min(0).max(1),
  basis: z.enum(TEST_RECOMMENDATION_BASES),
  graphDistance: z.number().int().nonnegative(),
  cochangeCount: z.number().int().positive().optional(),
  evidenceRefs: z.array(z.string().min(1)).optional(),
});

const TestGapSchema = z.strictObject({
  id: z.string().min(1),
  findingId: z.string().min(1),
  targetType: z.enum(IMPACT_TARGET_TYPES),
  targetId: z.string().min(1),
  targetPath: z.string().min(1),
  reason: z.enum(TEST_GAP_REASONS),
  coverageState: z.enum(COVERAGE_STATES),
});

const CoverageSectionSchema = z.strictObject({
  status: z.enum(["not-provided", "valid", "partially-mapped"]),
  format: z.enum(["istanbul", "v8"]).optional(),
  artifactDigest: z.string().regex(HEX64).optional(),
  files: z.array(
    z.strictObject({
      path: z.string().min(1),
      format: z.enum(["istanbul", "v8"]),
      stale: z.boolean(),
      fraction: z.number().min(0).max(1).nullable(),
    }),
  ),
  symbols: z.array(
    z.strictObject({
      symbolId: z.string().min(1),
      path: z.string().min(1),
      fraction: z.number().min(0).max(1).nullable(),
      state: z.enum([
        "observed-covered",
        "observed-uncovered",
        "partially-mapped",
        "stale",
        "no-coverage-data",
      ]),
      provenance: z.literal("runtime-observed"),
    }),
  ),
});

const RiskAssessmentSchema = z.strictObject({
  id: z.string().min(1),
  findingId: z.string().min(1),
  score: z.number().int().min(0).max(100),
  band: z.enum(RISK_BANDS),
  modelVersion: z.string().min(1),
  mode: z.enum(["full", "reduced"]),
  factors: z
    .array(
      z.strictObject({
        id: z.enum(RISK_FACTOR_IDS),
        rawValue: z.number(),
        normalized: z.number().min(0).max(1),
        weight: z.number().min(0).max(1),
        contribution: z.number().min(0).max(1),
        evidenceIds: z.array(z.string().min(1)),
      }),
    )
    .min(1),
});

/**
 * `impact-report@1.0` (Phase 3, unchanged) and `@1.1` (Phase 4, ADR-031
 * R8): discriminated-union parsing accepts legacy 1.0 documents; the
 * builder emits 1.1. Strictobjects reject risk-model-misuse fields at
 * every level (no analysis-level score exists in either version).
 */
const ImpactReportV10Schema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  tool: ImpactToolSchema,
  scan: ImpactScanSchemaV10,
  findings: z.array(ImpactFindingSchema),
  evidence: z.array(ImpactEvidenceSchema),
  gaps: z.array(GapSchema),
});

const ImpactReportV11Schema = z
  .strictObject({
    schemaVersion: z.literal("1.1"),
    tool: ImpactToolSchema,
    scan: ImpactScanSchemaV11,
    findings: z.array(ImpactFindingSchema),
    evidence: z.array(ImpactEvidenceSchema),
    gaps: z.array(GapSchema),
    testInventory: z.array(TestInventorySchema),
    recommendations: z.array(RecommendationSchema),
    testGaps: z.array(TestGapSchema),
    coverage: CoverageSectionSchema,
    riskAssessments: z.array(RiskAssessmentSchema),
  })
  .superRefine((report, ctx) => {
    const fail = (message: string): void => {
      ctx.addIssue({ code: "custom", message });
    };
    if (report.scan.findingCount !== report.findings.length) fail("scan.findingCount != findings length");
    if (report.scan.evidenceCount !== report.evidence.length) fail("scan.evidenceCount != evidence length");
    if (report.scan.gapCount !== report.gaps.length) fail("scan.gapCount != gaps length");
    if (report.scan.recommendationCount !== report.recommendations.length) {
      fail("scan.recommendationCount != recommendations length");
    }
    if (report.scan.testGapCount !== report.testGaps.length) fail("scan.testGapCount != testGaps length");
    if (report.scan.riskAssessmentCount !== report.riskAssessments.length) {
      fail("scan.riskAssessmentCount != riskAssessments length");
    }
    if (report.scan.coverageStatus !== report.coverage.status) {
      fail("scan.coverageStatus != coverage.status");
    }
    const expectedMode =
      report.riskAssessments.length === 0
        ? "none"
        : report.riskAssessments.every((a) => a.mode === "full")
          ? "full"
          : "reduced";
    if (report.scan.riskModelMode !== expectedMode) {
      fail("scan.riskModelMode inconsistent with assessments");
    }
    const findingIds = new Set(report.findings.map((f) => f.id));
    const assessmentOwners = new Set<string>();
    for (const a of report.riskAssessments) {
      if (assessmentOwners.has(a.findingId)) fail(`duplicate risk assessment for finding ${a.findingId}`);
      assessmentOwners.add(a.findingId);
      if (!findingIds.has(a.findingId)) fail(`risk assessment references unknown finding ${a.findingId}`);
    }
    for (const r of report.recommendations) {
      if (!findingIds.has(r.findingId)) fail(`recommendation references unknown finding ${r.findingId}`);
    }
    for (const g of report.testGaps) {
      if (!findingIds.has(g.findingId)) fail(`test gap references unknown finding ${g.findingId}`);
    }
  });

export const ImpactReportSchema = z.discriminatedUnion("schemaVersion", [
  ImpactReportV10Schema,
  ImpactReportV11Schema,
]);

export type ImpactReportV10 = z.infer<typeof ImpactReportV10Schema>;
export type ImpactReportV11 = z.infer<typeof ImpactReportV11Schema>;
export type ImpactReport = z.infer<typeof ImpactReportSchema>;
export type ImpactReportFinding = z.infer<typeof ImpactFindingSchema>;
export type ImpactReportEvidence = z.infer<typeof ImpactEvidenceSchema>;

export function parseImpactReport(input: unknown): ImpactReport {
  return ImpactReportSchema.parse(input);
}
