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

function normalizeSegments(path: string): string[] | undefined {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

function normalizeCoveragePath(raw: string, root: string): NormalizedPath {
  let candidate = raw.trim();
  if (candidate.length === 0) return { kind: "escape" };
  if (/^file:/iu.test(candidate)) {
    candidate = candidate.slice("file:".length);
    if (candidate.startsWith("//")) {
      candidate = candidate.slice(2);
      if (!candidate.startsWith("/")) {
        const slash = candidate.indexOf("/");
        const host = slash >= 0 ? candidate.slice(0, slash) : candidate;
        if (host.length > 0 && host.toLowerCase() !== "localhost") {
          return { kind: "escape" };
        }
        candidate = slash >= 0 ? candidate.slice(slash) : "/";
      }
    }
    // Percent-decode file: URLs before drive handling so encoded
    // drives (`file:///%44%3A/...`) normalize correctly.
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return { kind: "escape" };
    }
    // file:///D:/... — strip the slash before a drive letter.
    candidate = candidate.replace(/^\/([A-Za-z]:)/u, "$1");
  } else {
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(candidate);
    // A single-letter scheme is a Windows drive, not a URL scheme.
    if (schemeMatch !== null && (schemeMatch[1] as string).length > 1) {
      return { kind: "unmatched-format" };
    }
  }
  // Percent-decoding applies only to file: URLs (handled above) —
  // Istanbul keys are literal filesystem paths where "%20" may be a
  // real filename byte.
  candidate = candidate.replaceAll("\\", "/");
  // Collapse drive-letter double slashes (C://repo/...) to C:/...
  candidate = candidate.replace(/^([A-Za-z]:)\/+$/u, "$1/").replace(/^([A-Za-z]:)\/{2,}/u, "$1/");
  const rootNorm = root.replaceAll("\\", "/").replace(/\/+$/u, "");
  const isDrive = /^[A-Za-z]:\//u.test(candidate);
  const isAbsolute = candidate.startsWith("/") || isDrive;
  if (isAbsolute) {
    const caseInsensitive = isDrive || /^[A-Za-z]:/u.test(rootNorm);
    const candCmp = caseInsensitive ? candidate.toLowerCase() : candidate;
    const rootCmp = caseInsensitive ? rootNorm.toLowerCase() : rootNorm;
    if (candCmp === rootCmp) return { kind: "escape" };
    if (!candCmp.startsWith(`${rootCmp}/`)) return { kind: "escape" };
    const remainder = candidate.slice(rootNorm.length + 1);
    const segments = normalizeSegments(remainder);
    if (segments === undefined || segments.length === 0) return { kind: "escape" };
    return { kind: "relative", path: segments.join("/") };
  }
  const segments = normalizeSegments(candidate);
  if (segments === undefined || segments.length === 0) return { kind: "escape" };
  return { kind: "relative", path: segments.join("/") };
}

interface IstanbulStatement {
  readonly startLine: number;
  readonly count: number;
}

interface IstanbulFileData {
  /** Statements sorted by startLine; `coveredPrefix[i]` counts covered in [0,i). */
  readonly statements: IstanbulStatement[];
  readonly lines: number[];
  readonly coveredPrefix: number[];
  readonly stale: boolean;
}

function lookupManifestFile(
  manifestByPath: ReadonlyMap<string, ScannedFileLike>,
  lowerByPath: ReadonlyMap<string, string>,
  relative: string,
): ScannedFileLike | undefined {
  const exact = manifestByPath.get(relative);
  if (exact !== undefined) return exact;
  if (process.platform === "win32") {
    const actual = lowerByPath.get(relative.toLowerCase());
    return actual === undefined ? undefined : manifestByPath.get(actual);
  }
  return undefined;
}

interface ScannedFileLike {
  readonly path: string;
  readonly content: string;
}

function parseIstanbul(
  top: Record<string, unknown>,
  manifest: ScanManifest,
  gaps: AnalysisGap[],
): Map<string, IstanbulFileData> {
  const entries = Object.entries(top).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > MAX_COVERAGE_FILES) {
    throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage entry count exceeds the hard maximum.");
  }
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f] as const));
  const lowerByPath = new Map<string, string>();
  for (const p of [...manifestByPath.keys()].sort()) {
    const key = p.toLowerCase();
    if (!lowerByPath.has(key)) lowerByPath.set(key, p);
  }
  const files = new Map<string, IstanbulFileData>();
  let recordCount = 0;
  const bump = (n = 1): void => {
    recordCount += n;
    if (recordCount > MAX_COVERAGE_RECORDS) {
      throw new ChangeImpactError("E_LIMIT_EXCEEDED", "Coverage record count exceeds the hard maximum.");
    }
  };

  for (const [rawPath, value] of entries) {
    // Path resolution first (mirrors the V8 adapter): escaping/unmatched
    // entries are gapped without validating their bodies.
    const normalized = normalizeCoveragePath(rawPath, manifest.root);
    if (normalized.kind === "escape") {
      gaps.push({ code: "path-escape", detail: "coverage-path-outside-root", count: 1 });
      continue;
    }
    if (normalized.kind === "unmatched-format") {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-url-not-a-file-path", count: 1 });
      continue;
    }
    const manifestFile = lookupManifestFile(manifestByPath, lowerByPath, normalized.path);
    if (manifestFile === undefined) {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-file-not-in-snapshot", count: 1, filePath: normalized.path });
      continue;
    }
    const canonicalPath = manifestFile.path;
    if (files.has(canonicalPath)) {
      gaps.push({ code: "scan-error", detail: "duplicate-coverage-entry", count: 1, filePath: canonicalPath });
      continue;
    }

    if (!isPlainObject(value)) invalid(`Coverage entry for ${rawPath} is not an object.`);
    const statementMap = value.statementMap;
    const statementCounts = value.s;
    if (!isPlainObject(statementMap) || !isPlainObject(statementCounts)) {
      invalid(`Coverage entry for ${rawPath} lacks statementMap/s.`);
    }
    if (value.fnMap !== undefined) {
      if (!isPlainObject(value.fnMap)) invalid("fnMap is not an object.");
      bump(Object.keys(value.fnMap).length);
    }
    if (value.f !== undefined) {
      if (!isPlainObject(value.f)) invalid("f is not an object.");
      for (const [k, v] of Object.entries(value.f)) {
        counter(v, `f.${k}`);
        bump();
      }
    }
    if (value.branchMap !== undefined) {
      if (!isPlainObject(value.branchMap)) invalid("branchMap is not an object.");
      bump(Object.keys(value.branchMap).length);
    }
    if (value.b !== undefined) {
      if (!isPlainObject(value.b)) invalid("b is not an object.");
      for (const [k, v] of Object.entries(value.b)) {
        if (!Array.isArray(v)) invalid(`b.${k} is not an array.`);
        v.forEach((c) => {
          counter(c, `b.${k}`);
          bump();
        });
      }
    }

    const lineCount = manifestFile.content.split("\n").length;
    const statements: IstanbulStatement[] = [];
    let outOfRange = 0;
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
      if (!Object.hasOwn(statementCounts, id)) invalid(`Missing statement counter ${id}.`);
      const count = counter(statementCounts[id], `s.${id}`);
      bump();
      if (startLine > lineCount) {
        outOfRange += 1;
        continue;
      }
      statements.push({ startLine, count });
    }
    for (const key of Object.keys(statementCounts)) {
      if (!Object.hasOwn(statementMap, key)) invalid(`Statement counter ${key} has no statementMap entry.`);
    }
    if (outOfRange > 0) {
      gaps.push({ code: "scan-error", detail: "coverage-line-out-of-range", count: outOfRange, filePath: canonicalPath });
    }

    let stale = false;
    if (value.sourceHash !== undefined) {
      if (typeof value.sourceHash !== "string") invalid("sourceHash is not a string.");
      if (value.sourceHash.length > 0) {
        const contentBytes = Buffer.from(manifestFile.content, "utf8");
        const sha1 = createHash("sha1").update(contentBytes).digest("hex");
        const sha256 = createHash("sha256").update(contentBytes).digest("hex");
        const claimed = value.sourceHash.toLowerCase();
        stale = claimed !== sha1 && claimed !== sha256;
      }
    }

    statements.sort((a, b) => a.startLine - b.startLine);
    const coveredPrefix = [0];
    statements.forEach((s, i) => {
      coveredPrefix.push((coveredPrefix[i] as number) + (s.count > 0 ? 1 : 0));
    });
    files.set(canonicalPath, {
      statements,
      lines: statements.map((s) => s.startLine),
      coveredPrefix,
      stale,
    });
  }
  return files;
}

function istanbulFractionInSpan(
  data: IstanbulFileData,
  startLine: number,
  endLine: number,
): number | null {
  const lines = data.lines;
  const lowerBound = (target: number): number => {
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((lines[mid] as number) < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const lo = lowerBound(startLine);
  const hi = lowerBound(endLine + 1);
  const total = hi - lo;
  if (total === 0) return null;
  const covered = (data.coveredPrefix[hi] as number) - (data.coveredPrefix[lo] as number);
  return covered / total;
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
  const manifestByPath = new Map(manifest.files.map((f) => [f.path, f] as const));
  const lowerByPath = new Map<string, string>();
  for (const p of [...manifestByPath.keys()].sort()) {
    const key = p.toLowerCase();
    if (!lowerByPath.has(key)) lowerByPath.set(key, p);
  }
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
    const matched = lookupManifestFile(manifestByPath, lowerByPath, normalized.path);
    if (matched === undefined) {
      gaps.push({ code: "file-not-in-manifest", detail: "coverage-file-not-in-snapshot", count: 1, filePath: normalized.path });
      continue;
    }
    const canonicalPath = matched.path;
    const ranges = files.get(canonicalPath) ?? [];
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
    files.set(canonicalPath, ranges);
  }
  return files;
}

interface MergedCovered {
  readonly intervals: readonly { start: number; end: number }[];
  /** prefix[i] = total covered length of intervals[0..i). */
  readonly prefix: readonly number[];
}

/** Covered ranges merged once per file (sorted, non-overlapping) + prefix sums. */
function mergeCoveredRanges(ranges: readonly V8Range[]): MergedCovered {
  const covered = ranges
    .filter((r) => r.count > 0 && r.end > r.start)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const intervals: { start: number; end: number }[] = [];
  for (const r of covered) {
    const last = intervals[intervals.length - 1];
    if (last !== undefined && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end;
    } else {
      intervals.push({ ...r });
    }
  }
  const prefix = [0];
  intervals.forEach((r, i) => {
    prefix.push((prefix[i] as number) + (r.end - r.start));
  });
  return { intervals, prefix };
}

function coveredWithin(merged: MergedCovered, lo: number, hi: number): number {
  const { intervals, prefix } = merged;
  const bound = (pred: (r: { start: number; end: number }) => boolean): number => {
    let a = 0;
    let b = intervals.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (pred(intervals[mid] as { start: number; end: number })) a = mid + 1;
      else b = mid;
    }
    return a;
  };
  const first = bound((r) => r.end <= lo);
  const pastLast = bound((r) => r.start < hi);
  if (pastLast <= first) return 0;
  let total = (prefix[pastLast] as number) - (prefix[first] as number);
  const left = intervals[first] as { start: number; end: number };
  if (left.start < lo) total -= lo - left.start;
  const right = intervals[pastLast - 1] as { start: number; end: number };
  if (right.end > hi) total -= right.end - hi;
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
    // Note: exact-duplicate JSON keys are last-wins under JSON.parse
    // (deterministic); normalized-path duplicates are gapped downstream.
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
  if (requested !== "auto" && requested !== "istanbul" && requested !== "v8") {
    throw new ChangeImpactError("E_USAGE", `Unsupported coverage format "${String(requested)}".`);
  }
  if (requested === "v8") {
    if (!Array.isArray(top.result)) unsupported("Declared v8 coverage lacks a result array.");
    format = "v8";
  } else if (requested === "istanbul") {
    if (Array.isArray(top.result)) unsupported("Declared istanbul coverage has a v8 shape.");
    format = "istanbul";
  } else if (Array.isArray(top.result)) {
    if (Object.keys(top).length > 1) {
      unsupported("Ambiguous coverage artifact: v8 result plus additional top-level entries.");
    }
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
    const files = parseIstanbul(top, manifest, gaps);
    for (const [path, data] of files) {
      const total = data.statements.length;
      const covered = data.coveredPrefix[total] as number;
      fileObservations.push({
        path,
        format,
        stale: data.stale,
        fraction: data.stale ? null : total === 0 ? null : covered / total,
      });
      for (const symbol of artifacts.symbols) {
        if (symbol.path !== path) continue;
        const rawFraction = istanbulFractionInSpan(data, symbol.startLine, symbol.endLine);
        const fraction = data.stale ? null : rawFraction;
        symbolObservations.push({
          symbolId: symbol.id,
          path,
          fraction,
          state: stateForFraction(rawFraction, data.stale),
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
      const merged = mergeCoveredRanges(ranges);
      const fileLength = manifestFile.content.length;
      const coveredBytes = coveredWithin(merged, 0, fileLength);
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
          span <= 0 ? null : coveredWithin(merged, symbol.startOffset, symbol.endOffset) / span;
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

export const NOT_PROVIDED_COVERAGE: CoverageResult = Object.freeze({
  status: "not-provided",
  files: [],
  symbols: [],
  gaps: [],
}) as CoverageResult;
Object.freeze(NOT_PROVIDED_COVERAGE.files);
Object.freeze(NOT_PROVIDED_COVERAGE.symbols);
Object.freeze(NOT_PROVIDED_COVERAGE.gaps);
