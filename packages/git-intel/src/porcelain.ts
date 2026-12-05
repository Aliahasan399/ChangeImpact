/**
 * Milestone 2.3 Stage 2: pure, byte-oriented parser for
 * `git status --porcelain=v1 -z`. No filesystem access, no Git invocation.
 *
 * Status pairs are matched exactly: Git documents specific XY combinations,
 * not arbitrary products of recognized X and Y characters.
 */
import {
  ChangeImpactError,
  type AnalysisGap,
  type RawPath,
} from "@changeimpact/core";
import { rawPathFromBytes } from "./raw-path.js";

export type PorcelainStatusKind =
  | "ordinary"
  | "unmerged"
  | "untracked"
  | "unknown-status"
  | "ignored";

export interface PorcelainStatusRecord {
  readonly xy: string;
  readonly path: RawPath;
  readonly originalPath: RawPath | null;
  readonly kind: PorcelainStatusKind;
}

export interface PorcelainParseResult {
  readonly records: readonly PorcelainStatusRecord[];
  readonly gaps: readonly AnalysisGap[];
  readonly incomplete: boolean;
}

export interface PorcelainParseOptions {
  readonly maxRecords: number;
  readonly maxPathBytes: number;
}

const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

const SINGLE_PATH_PAIRS = new Set([
  " A", " M", " D", "M ", "MM", "MT", "MD", "T ", "TM", "TT", "TD",
  "A ", "AM", "AT", "AD", "D ", "??", "!!", "DA",
  ...UNMERGED,
]);

const TWO_PATH_PAIRS = new Set([
  "R ", "RM", "RT", "RD", "C ", "CM", "CT", "CD", " R", " C",
]);

const NUL = 0x00;
const SPACE = 0x20;

function structural(message: string, reason: string, details?: Record<string, unknown>): never {
  throw new ChangeImpactError("E_GIT", message, { reason, ...details });
}

function compareBytes(a: RawPath, b: RawPath): number {
  return Buffer.compare(Buffer.from(a.rawBase64, "base64"), Buffer.from(b.rawBase64, "base64"));
}

/** Total byte-wise ordering; original path sorts null-first. */
export function comparePorcelainRecords(a: PorcelainStatusRecord, b: PorcelainStatusRecord): number {
  const pathOrder = compareBytes(a.path, b.path);
  if (pathOrder !== 0) return pathOrder;
  const original =
    a.originalPath === null || b.originalPath === null
      ? a.originalPath === null && b.originalPath === null
        ? 0
        : a.originalPath === null
          ? -1
          : 1
      : compareBytes(a.originalPath, b.originalPath);
  if (original !== 0) return original;
  const x = (a.xy.charCodeAt(0) as number) - (b.xy.charCodeAt(0) as number);
  if (x !== 0) return x;
  return (a.xy.charCodeAt(1) as number) - (b.xy.charCodeAt(1) as number);
}

function checkCollisions(records: readonly PorcelainStatusRecord[]): void {
  const seen = new Set<string>();
  const byPath = new Map<string, string>();
  const destinations = new Set<string>();
  for (const record of records) {
    const key = [
      record.xy,
      record.path.rawBase64,
      record.originalPath?.rawBase64 ?? "",
    ].join("\u0001");
    if (seen.has(key)) {
      structural("Duplicate porcelain status record.", "duplicate-record");
    }
    seen.add(key);
    if (record.originalPath !== null) {
      if (destinations.has(record.path.rawBase64)) {
        structural("Duplicate rename/copy destination.", "duplicate-destination");
      }
      destinations.add(record.path.rawBase64);
    }
    const previous = byPath.get(record.path.rawBase64);
    if (previous !== undefined && previous !== record.xy) {
      structural("Conflicting status for the same path.", "conflicting-status-path");
    }
    byPath.set(record.path.rawBase64, record.xy);
  }
}

export function parsePorcelainStatus(
  bytes: Uint8Array,
  options: PorcelainParseOptions,
): PorcelainParseResult {
  const { maxRecords, maxPathBytes } = options;
  if (!Number.isInteger(maxRecords) || maxRecords < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid porcelain record limit.");
  }
  if (!Number.isInteger(maxPathBytes) || maxPathBytes < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid porcelain path limit.");
  }
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const records: PorcelainStatusRecord[] = [];
  const gaps: AnalysisGap[] = [];
  let offset = 0;

  function readPath(): RawPath {
    const start = offset;
    while (offset < buffer.length && buffer[offset] !== NUL) offset += 1;
    if (offset >= buffer.length) {
      structural("Unterminated porcelain pathname.", "unterminated-path");
    }
    const raw = buffer.subarray(start, offset);
    offset += 1;
    if (raw.length === 0) {
      structural("Empty porcelain pathname.", "empty-path");
    }
    if (raw.length > maxPathBytes) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Porcelain path length ${String(raw.length)} exceeds the ${String(maxPathBytes)} byte limit.`,
      );
    }
    return rawPathFromBytes(raw, maxPathBytes);
  }

  while (offset < buffer.length) {
    if (records.length >= maxRecords) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Porcelain record limit of ${String(maxRecords)} exceeded.`,
      );
    }
    if (offset + 3 >= buffer.length) {
      structural("Truncated porcelain record.", "truncated-record");
    }
    const x = buffer[offset] as number;
    const y = buffer[offset + 1] as number;
    if (x < 0x20 || x > 0x7e || y < 0x20 || y > 0x7e) {
      structural("Invalid control bytes in porcelain status.", "invalid-status-bytes");
    }
    if (buffer[offset + 2] !== SPACE) {
      structural("Missing separator in porcelain record.", "missing-separator");
    }
    const xy = buffer.subarray(offset, offset + 2).toString("ascii");
    offset += 3;

    if (SINGLE_PATH_PAIRS.has(xy)) {
      const path = readPath();
      let kind: PorcelainStatusKind = "ordinary";
      if (UNMERGED.has(xy)) kind = "unmerged";
      else if (xy === "??") kind = "untracked";
      else if (xy === "!!") {
        kind = "ignored";
        gaps.push({ code: "git-unknown-status", detail: "unexpected-ignored-record", count: 1 });
      }
      records.push({ xy, path, originalPath: null, kind });
      continue;
    }

    if (TWO_PATH_PAIRS.has(xy)) {
      const path = readPath();
      const originalPath = readPath();
      records.push({ xy, path, originalPath, kind: "ordinary" });
      continue;
    }

    // Unknown but correctly framed pair. Fail closed when a second pathname
    // might be present; never consume a following record as a rename source.
    if (xy.includes("R") || xy.includes("C")) {
      structural(
        "Unknown porcelain status pair may carry a second pathname.",
        "ambiguous-path-framing",
        { xy },
      );
    }
    const path = readPath();
    records.push({ xy, path, originalPath: null, kind: "unknown-status" });
    gaps.push({ code: "git-unknown-status", detail: "unrecognized-porcelain-xy", count: 1 });
  }

  checkCollisions(records);
  records.sort(comparePorcelainRecords);
  return { records, gaps, incomplete: gaps.length > 0 };
}
