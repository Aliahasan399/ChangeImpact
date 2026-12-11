/**
 * Milestone 2.3 Stage 2: pure, byte-oriented parser for `git diff --raw -z`.
 *
 * The parser performs no I/O: it consumes the raw stdout bytes of the approved
 * diff invocation and produces deterministic, sorted semantic records. Git path
 * bytes are never decoded for identity, comparison or ordering.
 */
import {
  ChangeImpactError,
  type AnalysisGap,
  type GitMode,
  type RawPath,
} from "@changeimpact/core";
import { rawPathFromBytes } from "./raw-path.js";

export type RawMode = GitMode | null;
export type RawOid = string | null;

export interface RawDiffRecordBase {
  readonly oldMode: RawMode;
  readonly newMode: RawMode;
  readonly oldOid: RawOid;
  readonly newOid: RawOid;
}

export type RawDiffRecord =
  | ({ readonly kind: "add"; readonly status: "A"; readonly path: RawPath } & RawDiffRecordBase)
  | ({ readonly kind: "delete"; readonly status: "D"; readonly path: RawPath } & RawDiffRecordBase)
  | ({
      readonly kind: "modify";
      readonly status: "M";
      readonly path: RawPath;
      readonly dissimilarity: number | null;
    } & RawDiffRecordBase)
  | ({ readonly kind: "typechange"; readonly status: "T"; readonly path: RawPath } & RawDiffRecordBase)
  | ({
      readonly kind: "rename";
      readonly status: "R";
      readonly oldPath: RawPath;
      readonly newPath: RawPath;
      readonly similarity: number;
    } & RawDiffRecordBase)
  | ({
      readonly kind: "copy";
      readonly status: "C";
      readonly oldPath: RawPath;
      readonly newPath: RawPath;
      readonly similarity: number;
    } & RawDiffRecordBase)
  | ({ readonly kind: "unmerged"; readonly status: "U"; readonly path: RawPath } & RawDiffRecordBase)
  | ({ readonly kind: "unknown"; readonly status: "X"; readonly path: RawPath } & RawDiffRecordBase);

/**
 * Exact byte range of one raw record in the original buffer (ADR-030 §8):
 * `start` is inclusive (the record's leading `:`), `end` is exclusive (just
 * after the terminal NUL). Rename/copy spans cover both pathname fields and
 * their internal NUL separator.
 */
export interface RawDiffSpan {
  readonly start: number;
  readonly end: number;
}

export interface RawDiffParseResult {
  readonly records: readonly RawDiffRecord[];
  readonly gaps: readonly AnalysisGap[];
  readonly incomplete: boolean;
  /**
   * Present only when span retention was requested. Parallel to `records`
   * (same order): each record was paired with its span before canonical
   * sorting, so `spans[i]` always describes `records[i]`'s original bytes.
   */
  readonly spans?: readonly RawDiffSpan[];
}

export interface RawDiffParseOptions {
  readonly maxRecords: number;
  readonly maxPathBytes: number;
  /** Opt-in span retention (ADR-030 §8); off by default, zero behavior change. */
  readonly retainSpans?: boolean;
}

const MODE_SET = new Set(["000000", "100644", "100755", "120000", "160000"]);
const ZERO_OID = "0000000000000000000000000000000000000000";
const NUL = 0x00;
const SPACE = 0x20;
const COLON = 0x3a;

const STATUS_RANK: Readonly<Record<string, number>> = {
  A: 0,
  C: 1,
  D: 2,
  M: 3,
  R: 4,
  T: 5,
  U: 6,
  X: 7,
};

function structural(message: string, reason: string): never {
  throw new ChangeImpactError("E_GIT", message, { reason });
}

const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_PRINTABLE_MAX = 0x7e;

function assertPrintableAscii(buffer: Buffer, field: string): void {
  for (const byte of buffer) {
    if (byte < ASCII_PRINTABLE_MIN || byte > ASCII_PRINTABLE_MAX) {
      structural(`Non-ASCII byte in raw diff ${field}.`, "invalid-header-byte");
    }
  }
}

function mapMode(field: Buffer): RawMode {
  if (field.length !== 6) {
    structural("Invalid raw diff mode length.", "invalid-mode");
  }
  assertPrintableAscii(field, "mode");
  const text = field.toString("ascii");
  if (!MODE_SET.has(text)) {
    structural(`Unsupported raw diff mode: ${text}`, "invalid-mode");
  }
  switch (text) {
    case "000000": return null;
    case "100644": return "file";
    case "100755": return "executable";
    case "120000": return "symlink";
    case "160000": return "submodule";
    default: return "unknown";
  }
}

function mapOid(field: Buffer): RawOid {
  if (field.length !== 40) {
    structural("Invalid raw diff OID length.", "invalid-oid");
  }
  for (const byte of field) {
    const isZero = byte === 0x30;
    const isLowerHex = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66);
    if (!isZero && !isLowerHex) {
      structural("Invalid byte in raw diff object identifier.", "invalid-oid");
    }
  }
  const text = field.toString("ascii");
  return text === ZERO_OID ? null : text;
}

function parseStatus(field: Buffer): { letter: string; suffix: string } {
  assertPrintableAscii(field, "status");
  const letterByte = field[0] as number;
  const letter = field.toString("ascii", 0, 1);
  if (letter === "A" || letter === "D" || letter === "T" || letter === "U" || letter === "X") {
    if (field.length !== 1) {
      structural(`Unexpected ${letter} suffix.`, "invalid-status");
    }
    return { letter, suffix: "" };
  }
  if (letter === "M") {
    if (field.length === 1) return { letter, suffix: "" };
    if (field.length !== 4) {
      structural("Malformed M score.", "invalid-score");
    }
    return { letter, suffix: field.toString("ascii", 1) };
  }
  if (letter === "R" || letter === "C") {
    if (field.length !== 4) {
      structural(`Missing or malformed ${letter} score.`, "invalid-score");
    }
    return { letter, suffix: field.toString("ascii", 1) };
  }
  structural(`Unsupported raw diff status byte: 0x${letterByte.toString(16)}.`, "invalid-status");
}

function parseScore(token: string, status: string): number {
  if (!/^[0-9]{3}$/u.test(token)) {
    structural(`Missing or malformed ${status} score.`, "invalid-score");
  }
  const score = Number(token);
  if (score > 100) {
    structural(`Score out of range for ${status}.`, "invalid-score");
  }
  return score;
}

function comparePathBytes(a: RawPath, b: RawPath): number {
  return Buffer.compare(Buffer.from(a.rawBase64, "base64"), Buffer.from(b.rawBase64, "base64"));
}

function compareNullable<T>(a: T | null, b: T | null, compare: (x: T, y: T) => number): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compare(a, b);
}

function sourceOf(record: RawDiffRecord): RawPath {
  return record.kind === "rename" || record.kind === "copy" ? record.oldPath : record.path;
}

function destinationOf(record: RawDiffRecord): RawPath {
  return record.kind === "rename" || record.kind === "copy" ? record.newPath : record.path;
}

function scoreOf(record: RawDiffRecord): number | null {
  if (record.kind === "rename" || record.kind === "copy") return record.similarity;
  if (record.kind === "modify") return record.dissimilarity;
  return null;
}

/** Total, byte-wise ordering; nullable fields sort first. */
export function compareRawDiffRecords(a: RawDiffRecord, b: RawDiffRecord): number {
  const comparisons: readonly number[] = [
    comparePathBytes(sourceOf(a), sourceOf(b)),
    comparePathBytes(destinationOf(a), destinationOf(b)),
    (STATUS_RANK[a.status] as number) - (STATUS_RANK[b.status] as number),
    compareNullable(a.oldMode, b.oldMode, (x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    compareNullable(a.newMode, b.newMode, (x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    compareNullable(a.oldOid, b.oldOid, (x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    compareNullable(a.newOid, b.newOid, (x, y) => (x < y ? -1 : x > y ? 1 : 0)),
    compareNullable(scoreOf(a), scoreOf(b), (x, y) => x - y),
  ];
  for (const value of comparisons) {
    if (value !== 0) return value;
  }
  return 0;
}

function assertUnique(records: readonly RawDiffRecord[]): void {
  const seen = new Set<string>();
  const destinations = new Set<string>();
  for (const record of records) {
    const key = [
      record.kind,
      sourceOf(record).rawBase64,
      destinationOf(record).rawBase64,
      record.oldMode ?? "",
      record.newMode ?? "",
      record.oldOid ?? "",
      record.newOid ?? "",
      String(scoreOf(record) ?? ""),
    ].join("\u0001");
    if (seen.has(key)) {
      structural("Duplicate raw diff record.", "duplicate-record");
    }
    seen.add(key);
    if (record.kind === "rename" || record.kind === "copy") {
      if (destinations.has(record.newPath.rawBase64)) {
        structural("Duplicate rename/copy destination.", "duplicate-destination");
      }
      destinations.add(record.newPath.rawBase64);
    }
  }
}

/**
 * Parse one NUL-framed raw diff byte stream. Empty input is a valid empty diff.
 */
function sameSemanticRecord(a: RawDiffRecord, b: RawDiffRecord): boolean {
  return a.kind === b.kind && compareRawDiffRecords(a, b) === 0;
}

/**
 * Validate retained spans against the original buffer (ADR-030 §8): count
 * equality, bounds, `:` start and terminal-NUL framing, internal-NUL counts
 * (one per path field), exact contiguous tiling of the whole buffer, and
 * per-span reparse equality against the paired record. Any deviation is a
 * structural `E_GIT` failure. `records[i]` must be the record `spans[i]`
 * was paired with before sorting.
 */
export function validateRawDiffSpans(
  bytes: Uint8Array,
  records: readonly RawDiffRecord[],
  spans: readonly RawDiffSpan[],
  options: { readonly maxPathBytes: number },
): void {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (spans.length !== records.length) {
    structural("Raw diff span/record count mismatch.", "span-count-mismatch");
  }
  if (spans.length === 0) {
    if (buffer.length !== 0) {
      structural("Non-empty raw diff buffer has no spans.", "span-gap");
    }
    return;
  }
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index] as RawDiffSpan;
    const record = records[index] as RawDiffRecord;
    if (
      !Number.isInteger(span.start) ||
      !Number.isInteger(span.end) ||
      span.start < 0 ||
      span.end <= span.start ||
      span.end > buffer.length
    ) {
      structural("Raw diff span is out of bounds.", "span-out-of-bounds");
    }
    if (buffer[span.start] !== COLON || buffer[span.end - 1] !== NUL) {
      structural("Raw diff span framing is invalid.", "span-framing");
    }
    let nulCount = 0;
    for (let at = span.start; at < span.end; at += 1) {
      if (buffer[at] === NUL) nulCount += 1;
    }
    // Status terminator plus one NUL per pathname field.
    const expectedNuls = record.kind === "rename" || record.kind === "copy" ? 3 : 2;
    if (nulCount !== expectedNuls) {
      structural("Raw diff span NUL framing is invalid.", "span-framing");
    }
  }
  const byStart = [...spans].sort((a, b) => a.start - b.start);
  if ((byStart[0] as RawDiffSpan).start !== 0) {
    structural("Raw diff spans do not cover the buffer start.", "span-gap");
  }
  for (let index = 1; index < byStart.length; index += 1) {
    const prev = byStart[index - 1] as RawDiffSpan;
    const curr = byStart[index] as RawDiffSpan;
    if (curr.start < prev.end) {
      structural("Raw diff spans overlap.", "span-overlap");
    }
    if (curr.start > prev.end) {
      structural("Raw diff spans leave a gap.", "span-gap");
    }
  }
  if ((byStart[byStart.length - 1] as RawDiffSpan).end !== buffer.length) {
    structural("Raw diff spans do not cover the buffer end.", "span-gap");
  }
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index] as RawDiffSpan;
    const record = records[index] as RawDiffRecord;
    let reparsed: RawDiffParseResult;
    try {
      reparsed = parseRawDiff(buffer.subarray(span.start, span.end), {
        maxRecords: 1,
        maxPathBytes: options.maxPathBytes,
      });
    } catch {
      structural("Raw diff span does not reparse.", "span-reparse-mismatch");
    }
    const reparsedRecord = reparsed.records[0] as RawDiffRecord | undefined;
    if (
      reparsedRecord === undefined ||
      !sameSemanticRecord(reparsedRecord, record) ||
      reparsed.gaps.length !== (record.kind === "unknown" ? 1 : 0)
    ) {
      structural("Raw diff span reparses to a different record.", "span-reparse-mismatch");
    }
  }
}

export function parseRawDiff(bytes: Uint8Array, options: RawDiffParseOptions): RawDiffParseResult {
  const { maxRecords, maxPathBytes, retainSpans = false } = options;
  if (!Number.isInteger(maxRecords) || maxRecords < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid raw diff record limit.");
  }
  if (!Number.isInteger(maxPathBytes) || maxPathBytes < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid raw diff path limit.");
  }
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length === 0) {
    return retainSpans
      ? { records: [], gaps: [], incomplete: false, spans: [] }
      : { records: [], gaps: [], incomplete: false };
  }

  const records: RawDiffRecord[] = [];
  const spans: RawDiffSpan[] = [];
  const gaps: AnalysisGap[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const recordStart = offset;
    if (records.length >= maxRecords) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Raw diff record limit of ${String(maxRecords)} exceeded.`,
      );
    }
    if (buffer[offset] !== COLON) {
      structural("Malformed raw diff record: missing ':' prefix.", "missing-prefix");
    }
    offset += 1;

    const fields: Buffer[] = [];
    for (let index = 0; index < 4; index += 1) {
      const start = offset;
      while (offset < buffer.length && buffer[offset] !== SPACE) offset += 1;
      if (offset >= buffer.length) {
        structural("Truncated raw diff header.", "truncated-header");
      }
      fields.push(buffer.subarray(start, offset));
      offset += 1;
    }

    const statusStart = offset;
    while (offset < buffer.length && buffer[offset] !== NUL) offset += 1;
    if (offset >= buffer.length) {
      structural("Missing NUL after raw diff status.", "missing-status-terminator");
    }
    const statusToken = buffer.subarray(statusStart, offset);
    offset += 1;

    function readPath(): RawPath {
      const start = offset;
      while (offset < buffer.length && buffer[offset] !== NUL) offset += 1;
      if (offset >= buffer.length) {
        structural("Unterminated raw diff path.", "unterminated-path");
      }
      const raw = buffer.subarray(start, offset);
      offset += 1;
      if (raw.length === 0) {
        structural("Empty raw diff path.", "empty-path");
      }
      if (raw.length > maxPathBytes) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `Raw diff path length ${String(raw.length)} exceeds the ${String(maxPathBytes)} byte limit.`,
        );
      }
      return rawPathFromBytes(raw, maxPathBytes);
    }

    const oldMode = mapMode(fields[0] as Buffer);
    const newMode = mapMode(fields[1] as Buffer);
    const oldOid = mapOid(fields[2] as Buffer);
    const newOid = mapOid(fields[3] as Buffer);
    const base = { oldMode, newMode, oldOid, newOid };
    const { letter, suffix } = parseStatus(statusToken);

    switch (letter) {
      case "A":
        if (suffix !== "") structural("Unexpected addition score.", "invalid-status");
        records.push({ kind: "add", status: "A", path: readPath(), ...base });
        break;
      case "D":
        if (suffix !== "") structural("Unexpected deletion score.", "invalid-status");
        records.push({ kind: "delete", status: "D", path: readPath(), ...base });
        break;
      case "M": {
        const dissimilarity = suffix === "" ? null : parseScore(suffix, "M");
        records.push({ kind: "modify", status: "M", path: readPath(), dissimilarity, ...base });
        break;
      }
      case "T":
        if (suffix !== "") structural("Unexpected typechange score.", "invalid-status");
        records.push({ kind: "typechange", status: "T", path: readPath(), ...base });
        break;
      case "U":
        if (suffix !== "") structural("Unexpected unmerged score.", "invalid-status");
        records.push({ kind: "unmerged", status: "U", path: readPath(), ...base });
        break;
      case "X":
        if (suffix !== "") structural("Unexpected unknown-status score.", "invalid-status");
        records.push({ kind: "unknown", status: "X", path: readPath(), ...base });
        gaps.push({ code: "git-unknown-status", detail: "raw-status-X", count: 1 });
        break;
      case "R":
      case "C": {
        const similarity = parseScore(suffix, letter);
        const oldPath = readPath();
        const newPath = readPath();
        records.push(
          letter === "R"
            ? { kind: "rename", status: "R", oldPath, newPath, similarity, ...base }
            : { kind: "copy", status: "C", oldPath, newPath, similarity, ...base },
        );
        break;
      }
      default:
        structural("Unsupported raw diff status.", "invalid-status");
    }
    if (retainSpans) {
      spans.push({ start: recordStart, end: offset });
    }
  }

  assertUnique(records);
  if (!retainSpans) {
    records.sort(compareRawDiffRecords);
    return { records, gaps, incomplete: gaps.length > 0 };
  }
  // Pair each record with its span BEFORE canonical sorting (ADR-030 §8);
  // the parallel arrays below preserve that pairing in sorted order.
  const paired = records.map((record, index) => ({
    record,
    span: spans[index] as RawDiffSpan,
  }));
  paired.sort((a, b) => compareRawDiffRecords(a.record, b.record));
  const sortedRecords = paired.map((pair) => pair.record);
  const sortedSpans = paired.map((pair) => pair.span);
  validateRawDiffSpans(buffer, sortedRecords, sortedSpans, { maxPathBytes });
  return { records: sortedRecords, gaps, incomplete: gaps.length > 0, spans: sortedSpans };
}
