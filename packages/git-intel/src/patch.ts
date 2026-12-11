/**
 * ADR-030 Stage 3 patch grammar (T6): byte-exact `diff --git` section
 * serializers, strict section parsing, R/C metadata decoding, index-line
 * validation, byte-oriented hunk parsing, and record↔section bijection.
 *
 * Everything operates on raw bytes: pathnames are never decoded as UTF-8
 * for identity, headers are compared as whole lines, and the section
 * splitter recognizes only exact unprefixed `diff --git ` lines at line
 * start — hunk-body content is never a section boundary.
 */
import { ChangeImpactError, type GitMode, type RawPath } from "@changeimpact/core";
import type { RawDiffRecord } from "./raw-diff.js";

const LF = 0x0a;
const MAX_SAFE = 9007199254740991n;
const ZERO_OID = "0".repeat(40);

function structural(message: string, reason: string): never {
  throw new ChangeImpactError("E_GIT", message, { reason });
}

function rawBytes(path: RawPath): Buffer {
  return Buffer.from(path.rawBase64, "base64");
}

function mustQuote(byte: number): boolean {
  return byte < 0x20 || byte === 0x7f || byte >= 0x80 || byte === 0x22 || byte === 0x5c;
}

const SHORT_ESCAPES = new Map<number, string>([
  [0x07, "\\a"],
  [0x08, "\\b"],
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0b, "\\v"],
  [0x0c, "\\f"],
  [0x0d, "\\r"],
  [0x22, '\\"'],
  [0x5c, "\\\\"],
]);

function quoteToken(token: Buffer): Buffer {
  let needsQuote = false;
  for (const byte of token) {
    if (mustQuote(byte)) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return token;
  const parts: string[] = ['"'];
  for (const byte of token) {
    const short = SHORT_ESCAPES.get(byte);
    if (short !== undefined) {
      parts.push(short);
    } else if (mustQuote(byte)) {
      parts.push(`\\${byte.toString(8).padStart(3, "0")}`);
    } else {
      parts.push(String.fromCharCode(byte));
    }
  }
  parts.push('"');
  return Buffer.from(parts.join(""), "ascii");
}

/** Git `quote_two` semantics: quote prefix+path as one pair iff either needs it. */
export function serializeQuoteTwo(prefix: string, pathBytes: Buffer): Buffer {
  return quoteToken(Buffer.concat([Buffer.from(prefix, "ascii"), pathBytes]));
}

/** Single-token serializer for R/C `from`/`to` lines: the name alone is quoted. */
export function serializeCStyleName(pathBytes: Buffer): Buffer {
  return quoteToken(pathBytes);
}

const UNESCAPES = new Map<string, number>([
  ["a", 0x07],
  ["b", 0x08],
  ["t", 0x09],
  ["n", 0x0a],
  ["v", 0x0b],
  ["f", 0x0c],
  ["r", 0x0d],
  ['"', 0x22],
  ["\\", 0x5c],
]);

/**
 * Strict `unquote_c_style` decoding of one whole token. Unquoted tokens are
 * returned as-is (canonicality is enforced by re-serialization at callers);
 * quoted tokens must span the entire input with only valid escapes.
 */
export function decodeCStyleName(token: Buffer): Buffer {
  if (token.length === 0 || token[0] !== 0x22) {
    return token;
  }
  if (token.length < 2 || token[token.length - 1] !== 0x22) {
    structural("Quoted pathname token is not terminated.", "invalid-cstyle");
  }
  const out: number[] = [];
  let index = 1;
  const last = token.length - 1;
  while (index < last) {
    const byte = token[index] as number;
    if (byte === 0x22) {
      structural("Unescaped quote inside quoted pathname token.", "invalid-cstyle");
    }
    if (byte !== 0x5c) {
      out.push(byte);
      index += 1;
      continue;
    }
    const next = token[index + 1];
    if (next === undefined || index + 1 >= last) {
      structural("Truncated escape in quoted pathname token.", "invalid-cstyle");
    }
    const ch = String.fromCharCode(next);
    const short = UNESCAPES.get(ch);
    if (short !== undefined) {
      out.push(short);
      index += 2;
      continue;
    }
    if (next >= 0x30 && next <= 0x37) {
      const d2 = token[index + 2];
      const d3 = token[index + 3];
      if (
        d2 === undefined ||
        d3 === undefined ||
        d2 < 0x30 ||
        d2 > 0x37 ||
        d3 < 0x30 ||
        d3 > 0x37 ||
        next > 0x33
      ) {
        structural("Malformed octal escape in quoted pathname token.", "invalid-cstyle");
      }
      out.push(((next - 0x30) << 6) | ((d2 - 0x30) << 3) | (d3 - 0x30));
      index += 4;
      continue;
    }
    structural("Invalid escape in quoted pathname token.", "invalid-cstyle");
  }
  return Buffer.from(out);
}

function recordPaths(record: RawDiffRecord): { oldPath: Buffer; newPath: Buffer } {
  if (record.kind === "rename" || record.kind === "copy") {
    return { oldPath: rawBytes(record.oldPath), newPath: rawBytes(record.newPath) };
  }
  const path = rawBytes(record.path);
  return { oldPath: path, newPath: path };
}

function modeOctal(mode: GitMode | null): string {
  switch (mode) {
    case "file":
      return "100644";
    case "executable":
      return "100755";
    case "symlink":
      return "120000";
    case "submodule":
      return "160000";
    default:
      return "000000";
  }
}

/** Exact `diff --git` header line content (without LF) for a fed record. */
export function patchHeaderLine(record: RawDiffRecord): Buffer {
  const { oldPath, newPath } = recordPaths(record);
  return Buffer.concat([
    Buffer.from("diff --git ", "ascii"),
    serializeQuoteTwo("a/", oldPath),
    Buffer.from(" ", "ascii"),
    serializeQuoteTwo("b/", newPath),
  ]);
}

function labelTokens(record: RawDiffRecord): { oldToken: Buffer; newToken: Buffer } {
  const { oldPath, newPath } = recordPaths(record);
  return {
    oldToken:
      record.oldOid === null
        ? Buffer.from("/dev/null", "ascii")
        : serializeQuoteTwo("a/", oldPath),
    newToken:
      record.newOid === null
        ? Buffer.from("/dev/null", "ascii")
        : serializeQuoteTwo("b/", newPath),
  };
}

function labelLine(prefix: string, token: Buffer): Buffer {
  const head = Buffer.from(`${prefix} `, "ascii");
  return token.includes(0x20)
    ? Buffer.concat([head, token, Buffer.from("\t", "ascii")])
    : Buffer.concat([head, token]);
}

export interface ParsedHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
}

export interface PatchSection {
  readonly record: RawDiffRecord;
  readonly binary: boolean;
  readonly hunks: readonly ParsedHunk[];
}

export interface PatchParseOptions {
  readonly maxHunks: number;
  readonly maxHunkLines: number;
}

interface Line {
  readonly content: Buffer;
}

function splitLines(buffer: Buffer): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (let at = 0; at < buffer.length; at += 1) {
    if (buffer[at] === LF) {
      lines.push({ content: buffer.subarray(start, at) });
      start = at + 1;
    }
  }
  if (start < buffer.length) {
    lines.push({ content: buffer.subarray(start) });
  }
  return lines;
}

const SECTION_PREFIX = Buffer.from("diff --git ", "ascii");
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const INDEX_LINE = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: ([0-9]{6}))?$/u;
const SIMILARITY_LINE = /^similarity index (\d+)%$/u;

function parseCoordinate(token: string | undefined, fallback: string): bigint {
  const value = BigInt(token ?? fallback);
  if (value > MAX_SAFE) {
    structural("Hunk coordinate exceeds the safe integer bound.", "hunk-coordinate-overflow");
  }
  return value;
}

function parseHunks(
  lines: readonly Line[],
  startIndex: number,
  endIndex: number,
  options: PatchParseOptions,
  totals: { hunks: number; lines: number },
): ParsedHunk[] {
  const hunks: ParsedHunk[] = [];
  let cursor = startIndex;
  let prevOldEnd = -1n;
  let prevNewEnd = -1n;
  while (cursor < endIndex) {
    const headerLine = (lines[cursor] as Line).content.toString("ascii");
    const match = HUNK_HEADER.exec(headerLine);
    if (match === null) {
      structural("Malformed hunk header.", "invalid-hunk-header");
    }
    const oldStart = parseCoordinate(match[1], "0");
    const oldLines = parseCoordinate(match[2], "1");
    const newStart = parseCoordinate(match[3], "0");
    const newLines = parseCoordinate(match[4], "1");
    if (oldLines === 0n && newLines === 0n) {
      structural("Hunk with both counts zero is invalid.", "invalid-hunk-counts");
    }
    if (oldLines > 0n && oldStart < 1n) {
      structural("Hunk old start must be at least 1 when oldLines is positive.", "invalid-hunk-counts");
    }
    if (newLines > 0n && newStart < 1n) {
      structural("Hunk new start must be at least 1 when newLines is positive.", "invalid-hunk-counts");
    }
    if (
      oldStart + oldLines > MAX_SAFE ||
      newStart + newLines > MAX_SAFE
    ) {
      structural("Hunk coordinate endpoint exceeds the safe integer bound.", "hunk-coordinate-overflow");
    }
    if (prevOldEnd >= 0n && oldStart < prevOldEnd) {
      structural("Hunk ranges overlap or are out of order (old side).", "hunk-overlap");
    }
    if (prevNewEnd >= 0n && newStart < prevNewEnd) {
      structural("Hunk ranges overlap or are out of order (new side).", "hunk-overlap");
    }

    totals.hunks += 1;
    totals.lines += Number(oldLines + newLines);
    if (totals.hunks > options.maxHunks || totals.lines > options.maxHunkLines) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        "Patch hunk or hunk-line aggregate limit exceeded.",
      );
    }

    cursor += 1;
    let removed = 0n;
    let added = 0n;
    let lastWasBody = false;
    let markerUsedForLine = false;
    while (removed < oldLines || added < newLines) {
      if (cursor >= endIndex) {
        structural("Truncated hunk body.", "truncated-hunk");
      }
      const body = (lines[cursor] as Line).content;
      const first = body[0];
      if (first === 0x2b) {
        // '+'
        added += 1n;
        lastWasBody = true;
        markerUsedForLine = false;
      } else if (first === 0x2d) {
        // '-'
        removed += 1n;
        lastWasBody = true;
        markerUsedForLine = false;
      } else if (first === 0x5c) {
        // '\ No newline at end of file'
        if (!lastWasBody || markerUsedForLine) {
          structural("Misplaced no-newline marker in hunk body.", "invalid-hunk-marker");
        }
        markerUsedForLine = true;
      } else if (first === 0x20) {
        structural("Context lines are rejected (unified=0).", "hunk-context-line");
      } else {
        structural("Unexpected hunk body line.", "invalid-hunk-body");
      }
      if (removed > oldLines || added > newLines) {
        structural("Hunk body exceeds declared counts.", "hunk-count-mismatch");
      }
      cursor += 1;
    }
    // One trailing no-newline marker may follow the final body line.
    if (cursor < endIndex && (lines[cursor] as Line).content[0] === 0x5c) {
      if (!lastWasBody || markerUsedForLine) {
        structural("Misplaced no-newline marker in hunk body.", "invalid-hunk-marker");
      }
      cursor += 1;
    }

    hunks.push({
      oldStart: Number(oldStart),
      oldLines: Number(oldLines),
      newStart: Number(newStart),
      newLines: Number(newLines),
    });
    prevOldEnd = oldStart + oldLines;
    prevNewEnd = newStart + newLines;
  }
  return hunks;
}

function abbrevIsPrefix(abbrev: string, fullOid: string | null): boolean {
  if (abbrev.length < 4 || abbrev.length > 40) return false;
  const target = fullOid ?? ZERO_OID;
  return target.startsWith(abbrev);
}

/**
 * Parse bounded `diff-pairs` stdout into validated sections, one per fed
 * record (ADR-030 §§19–21, 24). Bijection is content-bound: each section
 * header must byte-match exactly one fed record's serialized header;
 * duplicates, missing, surplus or ambiguous sections fail with `E_GIT`.
 * Sections may appear in any order relative to the feed; output follows
 * patch order.
 */
export function parsePatchSections(
  patch: Buffer,
  fed: readonly RawDiffRecord[],
  options: PatchParseOptions,
): readonly PatchSection[] {
  const lines = splitLines(patch);
  const byHeader = new Map<string, RawDiffRecord>();
  for (const record of fed) {
    const key = patchHeaderLine(record).toString("latin1");
    if (byHeader.has(key)) {
      structural("Duplicate patch section identity among fed records.", "ambiguous-section-identity");
    }
    byHeader.set(key, record);
  }

  const headerStarts: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const content = (lines[index] as Line).content;
    if (
      content.length >= SECTION_PREFIX.length &&
      content.subarray(0, SECTION_PREFIX.length).equals(SECTION_PREFIX)
    ) {
      headerStarts.push(index);
    }
  }
  if (lines.length > 0 && (headerStarts.length === 0 || headerStarts[0] !== 0)) {
    structural("Patch output does not begin with a section header.", "surplus-section-data");
  }
  if (headerStarts.length !== fed.length) {
    structural("Patch section count does not match fed record count.", "section-count-mismatch");
  }

  const totals = { hunks: 0, lines: 0 };
  const seen = new Set<RawDiffRecord>();
  const sections: PatchSection[] = [];

  for (let s = 0; s < headerStarts.length; s += 1) {
    const start = headerStarts[s] as number;
    const end = s + 1 < headerStarts.length ? (headerStarts[s + 1] as number) : lines.length;
    const headerKey = (lines[start] as Line).content.toString("latin1");
    const record = byHeader.get(headerKey);
    if (record === undefined) {
      structural("Patch section header matches no fed record.", "unknown-section");
    }
    if (seen.has(record)) {
      structural("Duplicate patch section for one fed record.", "duplicate-section");
    }
    seen.add(record);

    let cursor = start + 1;
    const expectLine = (expected: Buffer, what: string): void => {
      if (cursor >= end || !(lines[cursor] as Line).content.equals(expected)) {
        structural(`Expected ${what} in patch section.`, "invalid-section-grammar");
      }
      cursor += 1;
    };
    const ascii = (text: string): Buffer => Buffer.from(text, "ascii");

    // Mode metadata (§19 order: mode pair / add-delete marker).
    if (record.kind === "add") {
      expectLine(ascii(`new file mode ${modeOctal(record.newMode)}`), "new file mode line");
    } else if (record.kind === "delete") {
      expectLine(ascii(`deleted file mode ${modeOctal(record.oldMode)}`), "deleted file mode line");
    } else if (record.oldMode !== record.newMode) {
      expectLine(ascii(`old mode ${modeOctal(record.oldMode)}`), "old mode line");
      expectLine(ascii(`new mode ${modeOctal(record.newMode)}`), "new mode line");
    }

    // R/C extended metadata (§§18–20).
    if (record.kind === "rename" || record.kind === "copy") {
      if (cursor >= end) {
        structural("Missing similarity line in patch section.", "invalid-section-grammar");
      }
      const simMatch = SIMILARITY_LINE.exec((lines[cursor] as Line).content.toString("ascii"));
      if (simMatch === null || Number(simMatch[1]) !== record.similarity) {
        structural("Similarity line missing or mismatched in patch section.", "rc-similarity-mismatch");
      }
      cursor += 1;
      const { oldPath, newPath } = recordPaths(record);
      const fromPrefix = record.kind === "rename" ? "rename from " : "copy from ";
      const toPrefix = record.kind === "rename" ? "rename to " : "copy to ";
      const decodeField = (prefix: string, expectedPath: Buffer): void => {
        if (cursor >= end) {
          structural(`Missing ${prefix.trim()} line in patch section.`, "invalid-section-grammar");
        }
        const content = (lines[cursor] as Line).content;
        const prefixBytes = Buffer.from(prefix, "ascii");
        if (
          content.length < prefixBytes.length ||
          !content.subarray(0, prefixBytes.length).equals(prefixBytes)
        ) {
          structural(`Expected ${prefix.trim()} line in patch section.`, "invalid-section-grammar");
        }
        const token = content.subarray(prefixBytes.length);
        const decoded = decodeCStyleName(token);
        if (!serializeCStyleName(decoded).equals(token)) {
          structural("Non-canonical pathname encoding in patch section.", "rc-path-noncanonical");
        }
        if (!decoded.equals(expectedPath)) {
          structural("Decoded pathname does not match the fed record path.", "rc-path-mismatch");
        }
        cursor += 1;
      };
      decodeField(fromPrefix, oldPath);
      decodeField(toPrefix, newPath);
    }

    // Exactly one index line with independent abbreviations (§19).
    if (cursor >= end) {
      structural("Missing index line in patch section.", "invalid-section-grammar");
    }
    const indexMatch = INDEX_LINE.exec((lines[cursor] as Line).content.toString("ascii"));
    if (indexMatch === null) {
      structural("Malformed index line in patch section.", "invalid-index-line");
    }
    const [, oldAbbrev, newAbbrev, modeSuffix] = indexMatch as unknown as [
      string,
      string,
      string,
      string | undefined,
    ];
    if (!abbrevIsPrefix(oldAbbrev, record.oldOid) || !abbrevIsPrefix(newAbbrev, record.newOid)) {
      structural("Index abbreviation is not a prefix of its OID.", "invalid-index-abbrev");
    }
    const expectSuffix =
      record.kind !== "add" &&
      record.kind !== "delete" &&
      record.oldMode !== null &&
      record.oldMode === record.newMode;
    if (expectSuffix) {
      if (modeSuffix !== modeOctal(record.oldMode)) {
        structural("Index mode suffix missing or mismatched.", "invalid-index-suffix");
      }
    } else if (modeSuffix !== undefined) {
      structural("Unexpected index mode suffix in patch section.", "invalid-index-suffix");
    }
    cursor += 1;

    // Tail: binary marker xor labels+hunks xor empty A/D (§§16–17, 19, 24).
    let binary = false;
    let hunks: ParsedHunk[] = [];
    if (cursor < end && (lines[cursor] as Line).content[0] === 0x42 /* 'B' */) {
      const { oldToken, newToken } = labelTokens(record);
      const expected = Buffer.concat([
        Buffer.from("Binary files ", "ascii"),
        oldToken,
        Buffer.from(" and ", "ascii"),
        newToken,
        Buffer.from(" differ", "ascii"),
      ]);
      if (!(lines[cursor] as Line).content.equals(expected)) {
        structural("Binary marker does not match the fed record labels.", "invalid-binary-marker");
      }
      cursor += 1;
      binary = true;
    } else if (cursor < end) {
      const { oldToken, newToken } = labelTokens(record);
      expectLine(labelLine("---", oldToken), "--- label line");
      expectLine(labelLine("+++", newToken), "+++ label line");
      hunks = parseHunks(lines, cursor, end, options, totals);
      cursor = end;
    }
    if (cursor !== end) {
      structural("Unexpected trailing lines in patch section.", "invalid-section-grammar");
    }
    if (!binary && hunks.length === 0 && record.kind !== "add" && record.kind !== "delete") {
      structural("Patch section has neither binary marker nor hunks.", "missing-hunks");
    }

    sections.push({ record, binary, hunks });
  }

  if (seen.size !== fed.length) {
    structural("Patch sections do not bijectively cover fed records.", "section-count-mismatch");
  }
  return sections;
}
