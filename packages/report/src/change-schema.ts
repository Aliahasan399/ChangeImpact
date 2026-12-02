import {
  CERTAINTIES,
  COMPARISON_MODES,
  FILE_CHANGE_KINDS,
  GIT_MODES,
  SYMBOL_CHANGE_KINDS,
} from "@changeimpact/core";
import { z } from "zod";
import { GapSchema } from "./schema.js";

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const RawPathSchema = z.strictObject({
  display: z.string().min(1),
  rawBase64: z.string().regex(BASE64),
  rawDigest: z.string().regex(HEX64),
});

const HunkSchema = z.strictObject({
  id: z.string().min(1),
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
});

const FileChangeSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(FILE_CHANGE_KINDS),
  oldPath: RawPathSchema.optional(),
  newPath: RawPathSchema.optional(),
  oldOid: z.string().regex(HEX40).optional(),
  newOid: z.string().regex(HEX40).optional(),
  oldMode: z.enum(GIT_MODES).optional(),
  newMode: z.enum(GIT_MODES).optional(),
  modeChanged: z.boolean().optional(),
  similarity: z.number().min(0).max(100).optional(),
  copySource: RawPathSchema.optional(),
  binary: z.boolean(),
  hunks: z.array(HunkSchema),
  gaps: z.array(GapSchema),
});

const LineRangeSchema = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});

const SymbolChangeSchema = z.strictObject({
  id: z.string().min(1),
  changeId: z.string().min(1),
  hunkId: z.string().min(1).optional(),
  targetPath: RawPathSchema,
  symbolId: z.string().min(1).optional(),
  oldSymbolId: z.string().min(1).optional(),
  newSymbolId: z.string().min(1).optional(),
  kind: z.enum(SYMBOL_CHANGE_KINDS),
  certainty: z.enum(CERTAINTIES),
  confidenceBasis: z.string().min(1),
  lineRange: LineRangeSchema.optional(),
  alsoMatched: z.array(z.string().min(1)).optional(),
  evidenceRefs: z.array(z.string().min(1)).optional(),
});

const EffectiveLimitsSchema = z.strictObject({
  maxFileBytes: z.number().int().positive(),
  maxBlobBytes: z.number().int().positive(),
  maxGaps: z.number().int().positive(),
  maxSymbolMatchesPerHunk: z.number().int().positive(),
  maxRenameCandidates: z.number().int().positive(),
});

const ChangeToolSchema = z.strictObject({
  name: z.literal("changeimpact"),
  version: z.string().min(1),
  phase: z.literal("git-intelligence"),
});

const ChangeScanSchema = z.strictObject({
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
  hunkCount: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  effectiveLimits: EffectiveLimitsSchema,
});

/**
 * `change-report@1.0` (ADR-028). Strict by design: later-phase fields such as
 * impact, risk, testRecommendation, ai, and finding are rejected at every
 * level. Numeric confidence weights are internal only and cannot be serialized.
 */
export const ChangeReportSchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  tool: ChangeToolSchema,
  scan: ChangeScanSchema,
  files: z.array(FileChangeSchema),
  symbolChanges: z.array(SymbolChangeSchema),
  gaps: z.array(GapSchema),
});

export type ChangeReport = z.infer<typeof ChangeReportSchema>;
export type ChangeReportFile = z.infer<typeof FileChangeSchema>;
export type ChangeReportHunk = z.infer<typeof HunkSchema>;
export type ChangeReportSymbolChange = z.infer<typeof SymbolChangeSchema>;

export function parseChangeReport(input: unknown): ChangeReport {
  return ChangeReportSchema.parse(input);
}
