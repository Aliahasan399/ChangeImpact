/**
 * Allowlist sanitization of findings/graph query params coming from the
 * URL (ADR-033: unknown/invalid values never reach the API verbatim).
 */

export const RISK_BANDS = ["low", "medium", "high", "critical"] as const;
export const CERTAINTIES = ["confirmed", "probable", "inferred", "unknown"] as const;
export const CLASSIFICATIONS = [
  "direct",
  "transitive",
  "public-surface",
  "test-only",
  "unknown",
] as const;
export const FINDING_LIMITS = [25, 50, 100] as const;

export interface FindingsParams {
  band?: string;
  classification?: string;
  certainty?: string;
  minConfidence?: number;
  cursor?: string;
  limit: number;
  /** URL params that were present but invalid and therefore ignored. */
  dropped: string[];
}

type ParamBag = Record<string, string | string[] | undefined>;

function first(params: ParamBag, key: string): string | undefined {
  const value = params[key];
  if (Array.isArray(value)) return value[0];
  return value;
}

function oneOf<T extends readonly string[]>(
  value: string | undefined,
  allowed: T,
): T[number] | undefined {
  if (value === undefined) return undefined;
  return (allowed as readonly string[]).includes(value)
    ? (value as T[number])
    : undefined;
}

export function parseFindingsParams(params: ParamBag): FindingsParams {
  const dropped: string[] = [];
  // Empty values ("Any" selects submit band=) mean absent, never dropped.
  const bandRaw = first(params, "band");
  const band = oneOf(bandRaw, RISK_BANDS);
  if (bandRaw !== undefined && bandRaw.length > 0 && band === undefined) dropped.push("band");
  const classificationRaw = first(params, "classification");
  const classification = oneOf(classificationRaw, CLASSIFICATIONS);
  if (
    classificationRaw !== undefined &&
    classificationRaw.length > 0 &&
    classification === undefined
  ) {
    dropped.push("classification");
  }
  const certaintyRaw = first(params, "certainty");
  const certainty = oneOf(certaintyRaw, CERTAINTIES);
  if (
    certaintyRaw !== undefined &&
    certaintyRaw.length > 0 &&
    certainty === undefined
  ) {
    dropped.push("certainty");
  }
  const minRaw = first(params, "minConfidence");
  let minConfidence: number | undefined;
  if (minRaw !== undefined && minRaw.length > 0) {
    const parsed = Number(minRaw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      minConfidence = parsed;
    } else {
      dropped.push("minConfidence");
    }
  }
  const cursorRaw = first(params, "cursor");
  const cursor =
    cursorRaw !== undefined && cursorRaw.length > 0 && cursorRaw.length <= 4096
      ? cursorRaw
      : undefined;
  if (cursorRaw !== undefined && cursorRaw.length > 0 && cursor === undefined) {
    dropped.push("cursor");
  }
  const limitRaw = Number(first(params, "limit") ?? "50");
  const limit = (FINDING_LIMITS as readonly number[]).includes(limitRaw)
    ? limitRaw
    : 50;
  const limitParam = first(params, "limit");
  if (
    limitParam !== undefined &&
    limitParam.length > 0 &&
    !(FINDING_LIMITS as readonly number[]).includes(limitRaw)
  ) {
    dropped.push("limit");
  }
  return {
    band,
    classification,
    certainty,
    minConfidence,
    cursor,
    limit,
    dropped,
  };
}

export function findingsQueryString(params: FindingsParams): string {
  const search = new URLSearchParams();
  if (params.band !== undefined) search.set("band", params.band);
  if (params.classification !== undefined) {
    search.set("classification", params.classification);
  }
  if (params.certainty !== undefined) search.set("certainty", params.certainty);
  if (params.minConfidence !== undefined) {
    search.set("minConfidence", String(params.minConfidence));
  }
  if (params.cursor !== undefined) search.set("cursor", params.cursor);
  if (params.limit !== 50) search.set("limit", String(params.limit));
  const text = search.toString();
  return text.length > 0 ? `?${text}` : "";
}

/** Next-page params: same filters, new cursor (cursor stays filter-bound). */
export function nextPageParams(
  params: FindingsParams,
  nextCursor: string,
): FindingsParams {
  return { ...params, cursor: nextCursor, dropped: [] };
}

export interface GraphParams {
  rootId?: string;
  depth: number;
  dropped: string[];
}

export function parseGraphParams(params: ParamBag): GraphParams {
  const dropped: string[] = [];
  const rootRaw = first(params, "rootId");
  const rootId =
    rootRaw !== undefined && rootRaw.length > 0 && rootRaw.length <= 1024
      ? rootRaw
      : undefined;
  if (rootRaw !== undefined && rootRaw.length > 0 && rootId === undefined) {
    dropped.push("rootId");
  }
  const depthParam = first(params, "depth");
  const depthRaw =
    depthParam === undefined || depthParam.length === 0
      ? 2
      : Number(depthParam);
  const depthValid =
    Number.isInteger(depthRaw) && depthRaw >= 0 && depthRaw <= 4;
  const depth = depthValid ? depthRaw : 2;
  if (
    depthParam !== undefined &&
    depthParam.length > 0 &&
    !depthValid
  ) {
    dropped.push("depth");
  }
  return { rootId, depth, dropped };
}

export function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}
