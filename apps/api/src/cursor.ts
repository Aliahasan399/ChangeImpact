import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";

/**
 * Tamper-resistant pagination cursors (ADR-033 R-C/R-F): base64url JSON
 * payload + HMAC-SHA256 signature under the store's cursor.key.
 * Verification is constant-time; any mismatch decodes to null (→ 400).
 */
export function encodeCursor(payload: unknown, keyHex: string): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

export function decodeCursor<T>(
  raw: string,
  keyHex: string,
  schema: z.ZodType<T>,
): T | null {
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  // Canonical-encoding check (L2): non-canonical spellings (padding,
  // standard-base64 alphabets, trailing junk) never verify.
  if (Buffer.from(body, "base64url").toString("base64url") !== body) {
    return null;
  }
  const given = Buffer.from(signature, "base64url");
  if (given.toString("base64url") !== signature) return null;
  const wanted = createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(body)
    .digest();
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const result = schema.safeParse(parsed);
  return result.success ? result.data : null;
}
