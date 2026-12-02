import {
  CERTAINTIES,
  EDGE_KINDS,
  GAP_CODES,
  SOURCE_LANGUAGES,
  SYMBOL_KINDS,
} from "@changeimpact/core";
import { z } from "zod";

const FileSchema = z.strictObject({
  id: z.string().min(1),
  path: z.string().min(1),
  language: z.enum(SOURCE_LANGUAGES),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  loc: z.number().int().nonnegative(),
  isTest: z.boolean(),
  packageName: z.string().min(1).optional(),
});

const SymbolSchema = z.strictObject({
  id: z.string().min(1),
  fileId: z.string().min(1),
  path: z.string().min(1),
  name: z.string().min(1),
  qualifiedName: z.string().min(1),
  kind: z.enum(SYMBOL_KINDS),
  exported: z.boolean(),
  defaultExport: z.boolean(),
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  signatureHash: z.string().regex(/^[a-f0-9]{64}$/),
  bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
});

const EdgeSchema = z.strictObject({
  id: z.string().min(1),
  fromId: z.string().min(1),
  toId: z.string().min(1),
  fromType: z.enum(["file", "symbol"]),
  toType: z.enum(["file", "symbol"]),
  kind: z.enum(EDGE_KINDS),
  certainty: z.enum(CERTAINTIES),
  confidence: z.number().min(0).max(1),
  resolved: z.boolean(),
  specifier: z.string().optional(),
  spanStart: z.number().int().nonnegative().optional(),
  spanEnd: z.number().int().nonnegative().optional(),
});

export const GapSchema = z.strictObject({
  code: z.enum(GAP_CODES),
  filePath: z.string().min(1).optional(),
  detail: z.string().min(1).max(500),
  count: z.number().int().positive(),
});

const LanguagesSchema = z.strictObject({
  typescript: z.number().int().nonnegative(),
  tsx: z.number().int().nonnegative(),
  javascript: z.number().int().nonnegative(),
  jsx: z.number().int().nonnegative(),
});

const ToolSchema = z.strictObject({
  name: z.literal("changeimpact"),
  version: z.string().min(1),
  phase: z.literal("repository-intelligence"),
});

const ScanSchema = z.strictObject({
  scannerVersion: z.string().min(1),
  analyzerVersion: z.string().min(1),
  fileCount: z.number().int().nonnegative(),
  symbolCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  gapCount: z.number().int().nonnegative(),
  testFiles: z.number().int().nonnegative(),
  externalImports: z.number().int().nonnegative(),
  unresolvedImports: z.number().int().nonnegative(),
  languages: LanguagesSchema,
});

export const GraphSummarySchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  tool: ToolSchema,
  scan: ScanSchema,
  files: z.array(FileSchema),
  symbols: z.array(SymbolSchema),
  edges: z.array(EdgeSchema),
  gaps: z.array(GapSchema),
});

export type GraphSummary = z.infer<typeof GraphSummarySchema>;
export type GraphSummaryFile = z.infer<typeof FileSchema>;
export type GraphSummarySymbol = z.infer<typeof SymbolSchema>;
export type GraphSummaryEdge = z.infer<typeof EdgeSchema>;
export type GraphSummaryGap = z.infer<typeof GapSchema>;

export function parseGraphSummary(input: unknown): GraphSummary {
  return GraphSummarySchema.parse(input);
}
