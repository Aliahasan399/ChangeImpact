import {
  CERTAINTIES,
  COMPARISON_MODES,
  EVIDENCE_KINDS,
  IMPACT_CLASSIFICATIONS,
  IMPACT_TARGET_TYPES,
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

const ImpactScanSchema = z.strictObject({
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
  effectiveLimits: z.strictObject({
    maxFileBytes: z.number().int().positive(),
    maxBlobBytes: z.number().int().positive(),
    maxGaps: z.number().int().positive(),
    maxSymbolMatchesPerHunk: z.number().int().positive(),
    maxRenameCandidates: z.number().int().positive(),
  }),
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

/**
 * `impact-report@1.0` (ADR-008/009, M3-3). Strict by design: later-phase
 * fields such as risk scores, test recommendations, and AI content are
 * rejected at every level. Findings carry only bottleneck confidence
 * (minimum along the selected primary evidence path) — no risk fields.
 */
export const ImpactReportSchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  tool: ImpactToolSchema,
  scan: ImpactScanSchema,
  findings: z.array(ImpactFindingSchema),
  evidence: z.array(ImpactEvidenceSchema),
  gaps: z.array(GapSchema),
});

export type ImpactReport = z.infer<typeof ImpactReportSchema>;
export type ImpactReportFinding = z.infer<typeof ImpactFindingSchema>;
export type ImpactReportEvidence = z.infer<typeof ImpactEvidenceSchema>;

export function parseImpactReport(input: unknown): ImpactReport {
  return ImpactReportSchema.parse(input);
}
