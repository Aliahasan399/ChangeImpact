import {
  ChangeImpactError,
  rawPathDigest,
  type RawPath,
} from "@changeimpact/core";

const MAX_RAW_PATH_BYTES = 8_192;
const DEFAULT_RAW_PATH_BYTES = 4_096;

function hex2(value: number): string {
  return value.toString(16).padStart(2, "0");
}

function utf8SequenceLength(lead: number): number {
  if (lead <= 0x7f) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

function isValidUtf8Sequence(bytes: Buffer, start: number, length: number): boolean {
  for (let index = 1; index < length; index += 1) {
    const byte = bytes[start + index];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      return false;
    }
  }
  if (length === 3) {
    const second = bytes[start + 1] as number;
    if ((bytes[start] === 0xe0 && second < 0xa0) || (bytes[start] === 0xed && second > 0x9f)) {
      return false;
    }
  }
  if (length === 4) {
    const second = bytes[start + 1] as number;
    if ((bytes[start] === 0xf0 && second < 0x90) || (bytes[start] === 0xf4 && second > 0x8f)) {
      return false;
    }
  }
  return true;
}

/**
 * ADR-027: build the injective POSIX display form from raw Git path bytes.
 * Valid UTF-8 subsequences become characters; backslash, control characters
 * and invalid bytes are escaped so two distinct raw paths cannot collide.
 */
export function rawPathDisplay(bytes: Buffer): string {
  let display = "";
  let index = 0;
  while (index < bytes.length) {
    const byte = bytes[index] as number;

    if (byte === 0x5c) {
      display += "\\\\";
      index += 1;
      continue;
    }
    if (byte === 0x0a) {
      display += "\\n";
      index += 1;
      continue;
    }
    if (byte === 0x0d) {
      display += "\\r";
      index += 1;
      continue;
    }
    if (byte === 0x09) {
      display += "\\t";
      index += 1;
      continue;
    }
    if (byte < 0x20 || byte === 0x7f) {
      display += `\\u00${hex2(byte)}`;
      index += 1;
      continue;
    }

    const length = utf8SequenceLength(byte);
    if (length === 0) {
      display += `\\x${hex2(byte)}`;
      index += 1;
      continue;
    }
    if (length === 1) {
      display += String.fromCharCode(byte);
      index += 1;
      continue;
    }
    if (index + length > bytes.length || !isValidUtf8Sequence(bytes, index, length)) {
      display += `\\x${hex2(byte)}`;
      index += 1;
      continue;
    }

    const character = bytes.subarray(index, index + length).toString("utf8");
    const codePoint = character.codePointAt(0) as number;
    if (codePoint >= 0x80 && codePoint <= 0x9f) {
      display += `\\u00${hex2(codePoint)}`;
    } else {
      display += character;
    }
    index += length;
  }
  return display;
}

/**
 * Exact inverse of `rawPathDisplay` (ADR-027): decodes `\\`, `\n`, `\r`,
 * `\t`, `\u00XX` and `\xNN` escapes back to the original path bytes;
 * unescaped characters contribute their UTF-8 bytes. Malformed escapes
 * fail with `E_PATH_ESCAPE`.
 */
export function decodeRawPathDisplay(display: string): Buffer {
  const bytes: number[] = [];
  const chars = [...display];
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index] as string;
    if (ch !== "\\") {
      for (const byte of Buffer.from(ch, "utf8")) bytes.push(byte);
      continue;
    }
    const next = chars[index + 1];
    if (next === undefined) {
      throw new ChangeImpactError("E_PATH_ESCAPE", "Truncated escape in raw path display.");
    }
    if (next === "\\") bytes.push(0x5c);
    else if (next === "n") bytes.push(0x0a);
    else if (next === "r") bytes.push(0x0d);
    else if (next === "t") bytes.push(0x09);
    else if (next === "x") {
      const hex = (chars[index + 2] ?? "") + (chars[index + 3] ?? "");
      if (!/^[0-9a-f]{2}$/u.test(hex)) {
        throw new ChangeImpactError("E_PATH_ESCAPE", "Malformed \\x escape in raw path display.");
      }
      bytes.push(Number.parseInt(hex, 16));
      index += 3;
      continue;
    } else if (next === "u") {
      const hex4 = chars.slice(index + 2, index + 6).join("");
      if (!/^00[0-9a-f]{2}$/u.test(hex4)) {
        throw new ChangeImpactError("E_PATH_ESCAPE", "Malformed \\u escape in raw path display.");
      }
      bytes.push(Number.parseInt(hex4, 16));
      index += 5;
      continue;
    } else {
      throw new ChangeImpactError("E_PATH_ESCAPE", "Unknown escape in raw path display.");
    }
    index += 1;
  }
  return Buffer.from(bytes);
}

export function encodeRawPath(
  raw: Uint8Array | Buffer,
  maxBytes: number = DEFAULT_RAW_PATH_BYTES,
): RawPath {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RAW_PATH_BYTES) {
    throw new ChangeImpactError("E_USAGE", "Invalid raw path byte limit.");
  }
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length === 0) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Empty path rejected.");
  }
  if (bytes.length > maxBytes) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Path length ${String(bytes.length)} exceeds the ${String(maxBytes)} byte limit.`,
    );
  }
  if (bytes.includes(0)) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "NUL byte in path rejected.");
  }
  if (bytes[0] === 0x2f || /^[A-Za-z]:[\\/]/u.test(bytes.subarray(0, 3).toString("latin1"))) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Absolute path rejected.");
  }
  const segments = bytes.toString("latin1").split(/[\\/]/u);
  if (segments.includes("..")) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Path traversal rejected.");
  }

  const display = rawPathDisplay(bytes);
  return {
    display,
    rawBase64: bytes.toString("base64"),
    rawDigest: rawPathDigest(bytes),
  };
}

/**
 * ADR-027, Layer 2: build RawPath identity from Git pathname bytes without
 * applying any filesystem/materialization policy. Structural validity (non-empty,
 * length, no NUL) is checked here; platform-specific eligibility (device names,
 * traversal, drive/UNC prefixes) belongs to the filesystem boundary and must not
 * reject a byte sequence Git legitimately reports.
 */
export function rawPathFromBytes(
  raw: Uint8Array | Buffer,
  maxBytes: number = DEFAULT_RAW_PATH_BYTES,
): RawPath {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RAW_PATH_BYTES) {
    throw new ChangeImpactError("E_USAGE", "Invalid raw path byte limit.");
  }
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length === 0) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Empty path rejected.");
  }
  if (bytes.length > maxBytes) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Path length ${String(bytes.length)} exceeds the ${String(maxBytes)} byte limit.`,
    );
  }
  if (bytes.includes(0)) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "NUL byte in path rejected.");
  }
  return {
    display: rawPathDisplay(bytes),
    rawBase64: bytes.toString("base64"),
    rawDigest: rawPathDigest(bytes),
  };
}

export function decodeRawPathBase64(value: string): Buffer {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
    throw new ChangeImpactError("E_USAGE", "Invalid raw path base64.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new ChangeImpactError("E_USAGE", "Non-canonical raw path base64.");
  }
  return bytes;
}

export function rawPathFromBase64(value: string, maxBytes?: number): RawPath {
  return encodeRawPath(decodeRawPathBase64(value), maxBytes);
}
