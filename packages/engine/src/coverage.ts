/**
 * Optional Istanbul/V8 coverage ingestion (ADR-031, P4-2). Pure
 * transformation over a user-supplied artifact + head manifest/artifacts:
 * never executes tests, never reads the repository filesystem, and never
 * invents per-test attribution from aggregate counters (Tier 3 honesty).
 * Malformed artifacts fail typed (`E_COVERAGE_INVALID` /
 * `E_COVERAGE_UNSUPPORTED`); per-entry path escapes are gapped+skipped.
 * Only snapshot-relative paths are ever emitted.
 */
import { createHash } from "node:crypto";
import {
  ChangeImpactError,
  type AnalysisArtifacts,
  type AnalysisGap,
  type CoverageFileObservation,
  type CoverageFormat,
  type CoverageResult,
  type ScanManifest,
  type SymbolCoverageObservation,
} from "@changeimpact/core";

export interface CoverageInput {
  readonly bytes: Uint8Array;
  readonly format?: "auto" | CoverageFormat;
  /** Hard byte cap (default 64 MiB, hard max 256 MiB). */
  readonly maxBytes?: number;
}

export const COVERAGE_DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const COVERAGE_HARD_MAX_BYTES = 256 * 1024 * 1024;
const MAX_COVERAGE_FILES = 100_000;
const MAX_COVERAGE_RECORDS = 5_000_000;

function invalid(message: string): never {
  throw new ChangeImpactError("E_COVERAGE_INVALID", message);
}
function unsupported(message: string): never {
  throw new ChangeImpactError("E_COVERAGE_UNSUPPORTED", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function counter(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalid(`Invalid coverage counter for ${what}.`);
  }
  return value as number;
}

type NormalizedPath =
  | { readonly kind: "relative"; readonly path: string }
  | { readonly kind: "escape" }
  | { readonly kind: "unmatched-format" };

function normalizeCoveragePath(raw: string, root: string): NormalizedPath {
  let candidate = raw.trim();
  if (candidate.length === 0) return { kind: "escape" };
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(candidate);
  if (schemeMatch !== null) {
    if ((schemeMatch[1] as string).toLowerCase() !== "file") {
      return { kind: "unmatched-format" };
    }
    candidate = candidate.slice(schemeMatch[0].length);
    // file://host/path — only empty/localhost hosts map to local paths.
    if (!candidate.startsWith("/")) {
      const slash = candidate.indexOf("/");
      const host = slash >= 0 ? candidate.slice(0, slash) : candidate;
      if (host.length > 0 && host.toLowerCase() !== "localhost") {
        return { kind: "escape" };
      }
      candidate = slash >= 0 ? candidate.slice(slash) : "/";
    }
  }
  try {
    candidate = decodeURIComponent(candidate);
  } catch {
    return { kind: "escape" };
  }
  candidate = candidate.replaceAll("\\", "/");
  const rootNorm = root.replaceAll("\\", "/").replace(/\/+$/u, "");
  const isDrive = /^[A-Za-z]:\//u.test(candidate);
  const isAbsolute = candidate.startsWith("/") || isDrive;
  if (isAbsolute) {
    const caseInsensitive = isDrive || /^[A-Za-z]:/u.test(rootNorm);
    const candCmp = caseInsensitive ? candidate.toLowerCase() : candidate;
    const rootCmp = caseInsensitive ? rootNorm.toLowerCase() : rootNorm;
    if (candCmp === rootCmp) return { kind: "escape" };
    if (!candCmp.startsWith(`${rootCmp}/`)) return { kind: "escape" };
    return { kind: "relative", path: candidate.slice(rootNorm.length + 1) };
  }
  const segments: string[] = [];
  for (const segment of candidate.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return { kind: "escape" };
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return { kind: "escape" };
  return { kind: "relative", path: segments.join("/") };
}

interface IstanbulStatement {
  readonly startLine: number;
  readonly count: number;
}

interface IstanbulFileData {
  readonly statements: IstanbulStatement[];
  readonly stale: boolean;
}

function parseIstanbul(
  top: Record<string, unknown>,
  manifest: ScanManifest,
  gaps: AnalysisGap[],
): { files: Map<string, IstanbulFileData>; recordCount: number } {
  const entries = Object.entries(top).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > MAX_COVERAGE_FILES) {
    throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage entry count exceeds the hard maximum.");
  }
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f] as const));
  const files = new Map<string, IstanbulFileData>();
  let recordCount = 0;

  for (const [rawPath, value] of entries) {
    if (!isPlainObject(value)) invalid(`Coverage entry for ${rawPath} is not an object.`);
    const statementMap = value.statementMap;
    const statementCounts = value.s;
    if (!isPlainObject(statementMap) || !isPlainObject(statementCounts)) {
      invalid(`Coverage entry for ${rawPath} lacks statementMap/s.`);
    }
    // Validate optional sections when present (never silently ignore malformed counters).
    if (value.fnMap !== undefined && !isPlainObject(value.fnMap)) invalid("fnMap is not an object.");
    if (value.f !== undefined) {
      if (!isPlainObject(value.f)) invalid("f is not an object.");
      for (const [k, v] of Object.entries(value.f)) counter(v, `f.${k}`);
    }
    if (value.branchMap !== undefined && !isPlainObject(value.branchMap)) invalid("branchMap is not an object.");
    if (value.b !== undefined) {
      if (!isPlainObject(value.b)) invalid("b is not an object.");
      for (const [k, v] of Object.entries(value.b)) {
        if (!Array.isArray(v)) invalid(`b.${k} is not an array.`);
        v.forEach((c) => counter(c, `b.${k}`));
      }
    }

    const statements: IstanbulStatement[] = [];
    for (const [id, loc] of Object.entries(statementMap)) {
      if (!isPlainObject(loc) || !isPlainObject(loc.start) || !isPlainObject(loc.end)) {
        invalid(`Malformed statement location ${id}.`);
      }
      const startLine = loc.start.line;
      const startCol = loc.start.column;
      const endLine = loc.end.line;
      const endCol = loc.end.column;
      if (
        typeof startLine !== "number" || !Number.isSafeInteger(startLine) || startLine < 1 ||
        typeof startCol !== "number" || !Number.isSafeInteger(startCol) || startCol < 0 ||
        typeof endLine !== "number" || !Number.isSafeInteger(endLine) || endLine < startLine ||
        typeof endCol !== "number" || !Number.isSafeInteger(endCol) || endCol < 0 ||
        (endLine === startLine && endCol < startCol)
      ) {
        invalid(`Invalid statement range ${id}.`);
      }
      if (!(id in statementCounts)) invalid(`Missing statement counter ${id}.`);
      statements.push({ startLine, count: counter(statementCounts[id], `s.${id}`) });
      recordCount += 1;
      if (recordCount > MAX_COVERAGE_RECORDS) {
        throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage record count exceeds the hard maximum.");
      }
    }
    for (const key of Object.keys(statementCounts)) {
      if (!(key in statementMap)) invalid(`Statement counter ${key} has no statementMap entry.`);
    }

    const normalized = normalizeCoveragePath(rawPath, manifest.root);
    if (normalized.kind === "escape") {
      gaps.push({ code: "path-escape", detail: "coverage-path-outside-root", count: 1 });
      continue;
    }
    if (normalized.kind === "unmatched-format") {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-url-not-a-file-path", count: 1 });
      continue;
    }
    const manifestFile = manifestByPath.get(normalized.path);
    if (manifestFile === undefined) {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-file-not-in-snapshot", count: 1, filePath: normalized.path });
      continue;
    }
    if (files.has(normalized.path)) {
      gaps.push({ code: "scan-error", detail: "duplicate-coverage-entry", count: 1, filePath: normalized.path });
      continue;
    }
    let stale = false;
    if (typeof value.sourceHash === "string" && value.sourceHash.length > 0) {
      const contentBytes = Buffer.from(manifestFile.content, "utf8");
      const sha1 = createHash("sha1").update(contentBytes).digest("hex");
      const sha256 = createHash("sha256").update(contentBytes).digest("hex");
      stale = value.sourceHash !== sha1 && value.sourceHash !== sha256;
    }
    files.set(normalized.path, { statements, stale });
  }
  return { files, recordCount };
}

interface V8Range {
  readonly start: number;
  readonly end: number;
  readonly count: number;
}

function parseV8(
  top: Record<string, unknown>,
  manifest: ScanManifest,
  gaps: AnalysisGap[],
): Map<string, V8Range[]> {
  const result = top.result;
  if (!Array.isArray(result)) unsupported("V8 coverage lacks a result array.");
  if (result.length > MAX_COVERAGE_FILES) {
    throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage entry count exceeds the hard maximum.");
  }
  const manifestPaths = new Set(manifest.files.map((f) => f.path));
  const files = new Map<string, V8Range[]>();
  let recordCount = 0;

  for (const entry of result) {
    if (!isPlainObject(entry) || typeof entry.url !== "string" || !Array.isArray(entry.functions)) {
      invalid("Malformed V8 coverage entry.");
    }
    const normalized = normalizeCoveragePath(entry.url, manifest.root);
    if (normalized.kind === "escape") {
      gaps.push({ code: "path-escape", detail: "coverage-path-outside-root", count: 1 });
      continue;
    }
    if (normalized.kind === "unmatched-format") {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-url-not-a-file-path", count: 1 });
      continue;
    }
    if (!manifestPaths.has(normalized.path)) {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-file-not-in-snapshot", count: 1, filePath: normalized.path });
      continue;
    }
    const ranges = files.get(normalized.path) ?? [];
    for (const fn of entry.functions) {
      if (!isPlainObject(fn) || !Array.isArray(fn.ranges)) invalid("Malformed V8 function entry.");
      for (const range of fn.ranges) {
        if (!isPlainObject(range)) invalid("Malformed V8 range entry.");
        const start = range.startOffset;
        const end = range.endOffset;
        if (
          typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 ||
          typeof end !== "number" || !Number.isSafeInteger(end) || end < start
        ) {
          invalid("Invalid V8 range offsets.");
        }
        ranges.push({ start, end, count: counter(range.count, "range.count") });
        recordCount += 1;
        if (recordCount > MAX_COVERAGE_RECORDS) {
          throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage record count exceeds the hard maximum.");
        }
      }
    }
    files.set(normalized.path, ranges);
  }
  return files;
}

function coveredUnionLength(ranges: readonly V8Range[], lo: number, hi: number): number {
  const clipped = ranges
    .filter((r) => r.count > 0 && r.end > lo && r.start < hi)
    .map((r) => ({ start: Math.max(r.start, lo), end: Math.min(r.end, hi) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let total = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const r of clipped) {
    if (r.start > curEnd) {
      if (curEnd >= 0) total += curEnd - curStart;
      curStart = r.start;
      curEnd = r.end;
    } else if (r.end > curEnd) {
      curEnd = r.end;
    }
  }
  if (curEnd >= 0) total += curEnd - curStart;
  return total;
}

function stateForFraction(
  fraction: number | null,
  stale: boolean,
): SymbolCoverageObservation["state"] {
  if (stale) return "stale";
  if (fraction === null) return "no-coverage-data";
  if (fraction === 0) return "observed-uncovered";
  if (fraction === 1) return "observed-covered";
  return "partially-mapped";
}

export function parseCoverage(
  input: CoverageInput,
  manifest: ScanManifest,
  artifacts: AnalysisArtifacts,
): CoverageResult {
  const maxBytes = input.maxBytes ?? COVERAGE_DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > COVERAGE_HARD_MAX_BYTES) {
    throw new ChangeImpactError("E_USAGE", "Invalid coverage maxBytes bound.");
  }
  if (input.bytes.length > maxBytes) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Coverage artifact size ${input.bytes.length} exceeds the ${maxBytes}-byte cap.`,
    );
  }
  const digest = createHash("sha256").update(input.bytes).digest("hex");

  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
    parsed = JSON.parse(text) as unknown;
  } catch {
    invalid("Coverage artifact is not valid UTF-8 JSON.");
  }
  if (!isPlainObject(parsed)) {
    unsupported("Coverage artifact top level is not an object.");
  }
  const top = parsed as Record<string, unknown>;

  let format: CoverageFormat;
  const requested = input.format ?? "auto";
  if (requested === "v8") {
    if (!Array.isArray(top.result)) unsupported("Declared v8 coverage lacks a result array.");
    format = "v8";
  } else if (requested === "istanbul") {
    if (Array.isArray(top.result)) unsupported("Declared istanbul coverage has a v8 shape.");
    format = "istanbul";
  } else if (Array.isArray(top.result)) {
    format = "v8";
  } else {
    const values = Object.values(top);
    if (values.length === 0 || !values.every((v) => isPlainObject(v))) {
      unsupported("Unrecognized coverage artifact structure.");
    }
    format = "istanbul";
  }

  const gaps: AnalysisGap[] = [];
  const fileObservations: CoverageFileObservation[] = [];
  const symbolObservations: SymbolCoverageObservation[] = [];
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f] as const));

  if (format === "istanbul") {
    const { files } = parseIstanbul(top, manifest, gaps);
    for (const [path, data] of files) {
      const total = data.statements.length;
      const covered = data.statements.filter((s) => s.count > 0).length;
      fileObservations.push({
        path,
        format,
        stale: data.stale,
        fraction: total === 0 ? null : covered / total,
      });
      for (const symbol of artifacts.symbols) {
        if (symbol.path !== path) continue;
        const inSpan = data.statements.filter(
          (s) => s.startLine >= symbol.startLine && s.startLine <= symbol.endLine,
        );
        const fraction =
          inSpan.length === 0
            ? null
            : inSpan.filter((s) => s.count > 0).length / inSpan.length;
        symbolObservations.push({
          symbolId: symbol.id,
          path,
          fraction,
          state: stateForFraction(fraction, data.stale),
          provenance: "runtime-observed",
        });
      }
    }
  } else {
    const files = parseV8(top, manifest, gaps);
    for (const [path, ranges] of files) {
      const manifestFile = manifestByPath.get(path) as NonNullable<
        ReturnType<typeof manifestByPath.get>
      >;
      const fileLength = manifestFile.content.length;
      const coveredBytes = coveredUnionLength(ranges, 0, fileLength);
      fileObservations.push({
        path,
        format,
        stale: false,
        fraction: fileLength === 0 ? null : coveredBytes / fileLength,
      });
      for (const symbol of artifacts.symbols) {
        if (symbol.path !== path) continue;
        const span = symbol.endOffset - symbol.startOffset;
        const fraction =
          span <= 0 ? null : coveredUnionLength(ranges, symbol.startOffset, symbol.endOffset) / span;
        symbolObservations.push({
          symbolId: symbol.id,
          path,
          fraction,
          state: stateForFraction(fraction, false),
          provenance: "runtime-observed",
        });
      }
    }
  }

  fileObservations.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  symbolObservations.sort((a, b) => (a.symbolId < b.symbolId ? -1 : a.symbolId > b.symbolId ? 1 : 0));
  gaps.sort(
    (a, b) =>
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      ((a.filePath ?? "") < (b.filePath ?? "") ? -1 : (a.filePath ?? "") > (b.filePath ?? "") ? 1 : 0) ||
      (a.detail < b.detail ? -1 : a.detail > b.detail ? 1 : 0),
  );

  return {
    status: gaps.length > 0 ? "partially-mapped" : "valid",
    format,
    artifactDigest: digest,
    files: fileObservations,
    symbols: symbolObservations,
    gaps,
  };
}

export const NOT_PROVIDED_COVERAGE: CoverageResult = {
  status: "not-provided",
  files: [],
  symbols: [],
  gaps: [],
};
