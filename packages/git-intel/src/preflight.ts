/**
 * ADR-030 §11 object preflight: streamed `cat-file --batch-check` size
 * lookup for the distinct present-side blob OIDs of a changeset.
 *
 * Queries are fed over the bounded streaming runner as exact 41-byte lines
 * (40-hex OID + LF), deduplicated by first appearance. Responses are matched
 * back by explicit OID identity (never by position alone), sizes are parsed
 * as `BigInt` under the canonical grammar and the 2^64-1 bound, and the
 * whole exchange is capped at `min(16 MiB, maxOutputBytes)`.
 */
import { ChangeImpactError } from "@changeimpact/core";
import {
  catFileBatchCheckArgs,
  validateOid,
  type GitRunner,
} from "./exec.js";

const MAX_PREFLIGHT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_UINT64 = 18446744073709551615n;
const SIZE_GRAMMAR = /^(0|[1-9][0-9]{0,19})$/u;
const RESPONSE_LINE = /^([0-9a-f]{40}) (\S+) (\S+)$/u;
const MISSING_LINE = /^([0-9a-f]{40}) missing$/u;

function malformed(message: string): never {
  throw new ChangeImpactError("E_GIT", message);
}

/**
 * Resolve present-side blob sizes for `presentOids`, returned as an
 * insertion-ordered map keyed by normalized OID in first-appearance order.
 *
 * @throws E_USAGE for malformed OID input or an invalid changed-file bound.
 * @throws E_LIMIT_EXCEEDED when distinct OIDs exceed `2 * maxChangedFiles`.
 * @throws E_GIT_UNSUPPORTED for a missing or non-blob required object.
 * @throws E_GIT for any malformed, truncated, extra, duplicated or
 *   mis-identified response, and for transport failures from the runner.
 */
export async function preflightBlobSizes(
  runner: GitRunner,
  presentOids: readonly string[],
  options: { readonly maxChangedFiles: number },
): Promise<Map<string, bigint>> {
  const { maxChangedFiles } = options;
  if (!Number.isSafeInteger(maxChangedFiles) || maxChangedFiles < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid maxChangedFiles bound for preflight.");
  }
  const maxQueries = 2 * maxChangedFiles;
  const distinct: string[] = [];
  const seen = new Set<string>();
  for (const raw of presentOids) {
    const oid = validateOid(raw);
    if (!seen.has(oid)) {
      seen.add(oid);
      distinct.push(oid);
    }
  }
  if (distinct.length > maxQueries) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Preflight query count ${distinct.length} exceeds the ${maxQueries} bound.`,
    );
  }
  const sizes = new Map<string, bigint>();
  if (distinct.length === 0) {
    return sizes;
  }

  async function* queries(): AsyncIterable<Uint8Array> {
    for (const oid of distinct) {
      yield Buffer.from(`${oid}\n`, "ascii");
    }
  }

  const cap = Math.min(MAX_PREFLIGHT_OUTPUT_BYTES, runner.config.maxOutputBytes);
  const result = await runner.runWithStdin(catFileBatchCheckArgs(), queries(), cap);

  const text = result.stdout.toString("ascii");
  const lines = text.split("\n");
  // Git terminates every response line; exactly one trailing empty segment
  // from the final LF is expected and discarded. Anything beyond that is
  // an extra record and fails the count check below.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length !== distinct.length) {
    malformed(
      `Preflight response count ${lines.length} does not match query count ${distinct.length}.`,
    );
  }

  for (let index = 0; index < distinct.length; index += 1) {
    const expectedOid = distinct[index] as string;
    const line = lines[index] as string;
    const missing = MISSING_LINE.exec(line);
    if (missing !== null) {
      if (missing[1] !== expectedOid) {
        malformed("Preflight missing-response OID does not match the requested OID.");
      }
      throw new ChangeImpactError("E_GIT_UNSUPPORTED", `Object is missing: ${expectedOid}`, {
        oid: expectedOid,
      });
    }
    const match = RESPONSE_LINE.exec(line);
    if (match === null) {
      malformed(`Malformed preflight response line: ${line.slice(0, 80)}`);
    }
    const [, responseOid, type, sizeToken] = match as unknown as [string, string, string, string];
    if (responseOid !== expectedOid) {
      malformed("Preflight response OID does not match the requested OID order.");
    }
    if (type !== "blob") {
      throw new ChangeImpactError(
        "E_GIT_UNSUPPORTED",
        `Object is not a blob (type ${type}): ${expectedOid}`,
        { oid: expectedOid, type },
      );
    }
    if (!SIZE_GRAMMAR.test(sizeToken)) {
      malformed(`Malformed preflight object size: ${sizeToken.slice(0, 32)}`);
    }
    const size = BigInt(sizeToken);
    if (size > MAX_UINT64) {
      malformed(`Preflight object size exceeds 2^64-1: ${sizeToken.slice(0, 32)}`);
    }
    sizes.set(expectedOid, size);
  }
  return sizes;
}
