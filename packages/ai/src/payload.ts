import { createHash } from "node:crypto";
import {
  parseImpactReport,
  type ImpactReport,
} from "@changeimpact/report";
import { z } from "zod";
import { aiError } from "./errors.js";

/**
 * Single-finding AI payload (ADR-032 items 6, R-B, R-H). Built only from a
 * validated report; `repositoryId` is deliberately never included. The
 * shape is strict-validated before anything leaves the process.
 */

export const AI_PAYLOAD_SCHEMA_VERSION = "ai-payload@1.0";

const PayloadEvidenceSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.string().min(1),
  filePath: z.string().min(1),
  edgeId: z.string().min(1),
  certainty: z.string().min(1),
  confidence: z.number().min(0).max(1),
  spanStart: z.number().int().nonnegative().optional(),
  spanEnd: z.number().int().nonnegative().optional(),
  specifier: z.string().min(1).optional(),
});

const PayloadCoverageSchema = z.strictObject({
  status: z.enum(["not-provided", "valid", "partially-mapped"]),
  observation: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("symbol"),
      symbolId: z.string().min(1),
      path: z.string().min(1),
      fraction: z.number().min(0).max(1).nullable(),
      state: z.string().min(1),
      provenance: z.literal("runtime-observed"),
    }),
    z.strictObject({
      kind: z.literal("file"),
      path: z.string().min(1),
      format: z.enum(["istanbul", "v8"]),
      stale: z.boolean(),
      fraction: z.number().min(0).max(1).nullable(),
    }),
  ]),
});

export const AiPayloadSchema = z.strictObject({
  schemaVersion: z.literal(AI_PAYLOAD_SCHEMA_VERSION),
  report: z.strictObject({
    reportSchemaVersion: z.enum(["1.0", "1.1"]),
    analysisId: z.string().regex(/^[a-f0-9]{64}$/u),
    comparison: z.enum(["merge-base", "direct"]),
  }),
  finding: z.strictObject({
    id: z.string().min(1),
    targetType: z.enum(["file", "symbol"]),
    targetId: z.string().min(1),
    targetPath: z.string().min(1),
    classification: z.string().min(1),
    depth: z.number().int().positive(),
    certainty: z.string().min(1),
    confidence: z.number().min(0).max(1),
    seedId: z.string().min(1),
  }),
  evidence: z.array(PayloadEvidenceSchema).min(1),
  riskAssessment: z
    .strictObject({
      id: z.string().min(1),
      score: z.number().int().min(0).max(100),
      band: z.enum(["low", "medium", "high", "critical"]),
      modelVersion: z.string().min(1),
      mode: z.enum(["full", "reduced"]),
      factors: z
        .array(
          z.strictObject({
            id: z.string().min(1),
            rawValue: z.number(),
            normalized: z.number().min(0).max(1),
            weight: z.number().min(0).max(1),
            contribution: z.number().min(0).max(1),
            evidenceIds: z.array(z.string().min(1)),
          }),
        )
        .min(1),
    })
    .optional(),
  recommendations: z.array(
    z.strictObject({
      id: z.string().min(1),
      testPath: z.string().min(1),
      tier: z.union([z.literal(1), z.literal(2), z.literal(4)]),
      certainty: z.string().min(1),
      confidence: z.number().min(0).max(1),
      basis: z.string().min(1),
    }),
  ),
  testGaps: z.array(
    z.strictObject({
      id: z.string().min(1),
      reason: z.string().min(1),
      coverageState: z.string().min(1),
    }),
  ),
  coverage: PayloadCoverageSchema.optional(),
  gaps: z.array(
    z.strictObject({
      code: z.string().min(1),
      detail: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
  omitted: z.array(z.string().min(1)),
});

export type AiPayload = z.infer<typeof AiPayloadSchema>;

export interface PayloadPreview {
  findingId: string;
  byteSize: number;
  sha256: string;
  omitted: string[];
  redactedCount: number;
  evidenceCount: number;
  recommendationCount: number;
}

export interface BuiltPayload {
  payload: AiPayload;
  /** Compact wire serialization (R-H): dry-run bytes equal sent bytes. */
  serialized: string;
  byteSize: number;
  preview: PayloadPreview;
}

// --- Secret redaction (free-text fields only; R-H) ---

const PEM_RE =
  /-----BEGIN[^-]*PRIVATE KEY-----(?:[\s\S]*?-----END[^-]*PRIVATE KEY-----|[\s\S]*$)/gu;
const AUTHORIZATION_RE =
  /(authorization\s*[:=]\s*)(?:[A-Za-z][\w-]*\s+)?[^\s,;]+/giu;
const BEARER_RE = /\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/giu;
// Name may carry prefixes (mytoken), an optional plural, and optional
// surrounding quotes (JSON form); separator may be =/==/:/:: and the
// value may not itself start with `=` (F4–F6).
// Prefix run is length-bounded (N1): unbounded lazy expansion made this
// quadratic on long no-match inputs (12s at 50 KB); {0,32} keeps it linear.
const ASSIGNMENT_RE =
  /((?:["']?[A-Za-z0-9_-]{0,32}?(?:secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)s?["']?)\s*[:=]{1,2}\s*)("[^"]*"|'[^']*'|[^\s,;}=\]]+)/giu;
const ENTROPY_TOKEN_RE = /[A-Za-z0-9_\-+/=]{24,}/gu;

function shannonEntropy(token: string): number {
  const counts = new Map<string, number>();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksHighEntropy(token: string): boolean {
  const classes =
    (/[a-z]/u.test(token) ? 1 : 0) +
    (/[A-Z]/u.test(token) ? 1 : 0) +
    (/[0-9]/u.test(token) ? 1 : 0);
  return (
    classes >= 3 &&
    new Set(token).size >= 12 &&
    shannonEntropy(token) >= 4.2
  );
}

export interface RedactionResult {
  text: string;
  redactions: number;
}

/**
 * Layered secret redaction for free-text payload fields (gap detail,
 * evidence specifier). Best-effort by design — documented residual risk
 * in ADR-032; structured IDs and validated paths are never passed here.
 */
export function redactSecrets(input: string): RedactionResult {
  let redactions = 0;
  let text = input.replace(PEM_RE, () => {
    redactions += 1;
    return "[REDACTED]";
  });
  text = text.replace(AUTHORIZATION_RE, (_match, prefix: string) => {
    redactions += 1;
    return `${prefix}[REDACTED]`;
  });
  // Bearer before assignments (F4): otherwise `password=Bearer <token>`
  // redacts only the word Bearer and orphans the credential.
  text = text.replace(BEARER_RE, (_match, prefix: string) => {
    redactions += 1;
    return `${prefix}[REDACTED]`;
  });
  text = text.replace(ASSIGNMENT_RE, (_match, prefix: string) => {
    redactions += 1;
    return `${prefix}[REDACTED]`;
  });
  text = text.replace(ENTROPY_TOKEN_RE, (token) => {
    if (looksHighEntropy(token)) {
      redactions += 1;
      return "[REDACTED]";
    }
    return token;
  });
  return { text, redactions };
}

// --- Path policy (R-H) ---

// Non-global on purpose (F1): a /g regex used with .test() carries
// lastIndex across calls and can miss controls after a previous match.
const CONTROL_TEST_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function hasControls(value: string): boolean {
  return CONTROL_TEST_RE.test(value);
}

const SECRET_BASENAME_RES: readonly RegExp[] = [
  /^\.env/iu,
  /\.pem$/iu,
  /\.key$/iu,
  /\.p12$/iu,
  /\.pfx$/iu,
  /^id_rsa/iu,
  /^id_ed25519/iu,
  /^\.npmrc$/iu,
  /^\.pypirc$/iu,
  /^\.netrc$/iu,
  /^credentials[^/]*\.json$/iu,
  /^secrets[^/]*\.json$/iu,
  /\.tfstate($|\.)/iu,
];

function payloadInvalid(message: string): Error {
  return aiError("E_AI_PAYLOAD_INVALID", message);
}

// Free-text path/URL policy (final-review MEDIUM-1 + LOW hardening):
// structured path fields are checked by assertSafeRelativePath, but
// specifiers and gap details are prose that can embed absolute paths or
// credential-bearing URLs. Non-global regexes only (stateless .test()).
// Tradeoff: credential-free scheme URLs with paths also match the
// double-slash arm — fail-closed by design (fallback remains available).
const ABS_UNIX_RE = /(?:^|[\s"'`(<;=:{\[])\/{1,2}(?:[\w.-]+\/)/u;
const ABS_DRIVE_RE = /(?:^|[\s"'`(<;=:{\[])[A-Za-z]:[\\/]/u;
const URL_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/[^/\s/@"]+@/iu;
const FILE_URL_RE = /\bfile:\/\//iu;
const UNC_OR_BACKSLASH_RE = /\\\\|(?:^|[\s"'`(<;=:{\[])\\[\w]/u;

function assertFreeTextSafe(text: string): void {
  if (
    ABS_UNIX_RE.test(text) ||
    ABS_DRIVE_RE.test(text) ||
    URL_USERINFO_RE.test(text) ||
    FILE_URL_RE.test(text) ||
    UNC_OR_BACKSLASH_RE.test(text)
  ) {
    throw payloadInvalid(
      "AI payload free text contains an absolute path or credential-bearing URL.",
    );
  }
}

/** Display paths only: relative, POSIX, no traversal/controls/secrets. */
export function assertSafeRelativePath(value: string): void {
  if (
    value.length === 0 ||
    hasControls(value) ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    // Backslash forms defeat the POSIX split below (F3): legitimate
    // display paths in this system never contain one.
    value.includes("\\") ||
    /^[A-Za-z]:/u.test(value) ||
    value.split("/").includes("..")
  ) {
    throw payloadInvalid("AI payload contains an unsafe path.");
  }
  const basename = value.split("/").pop() ?? value;
  if (SECRET_BASENAME_RES.some((pattern) => pattern.test(basename))) {
    throw payloadInvalid("AI payload path refers to sensitive material.");
  }
}

// --- Builder ---

const MAX_RECOMMENDATIONS = 10;
const MAX_GAPS = 10;

export interface BuildPayloadOptions {
  maxPayloadBytes: number;
}

export function buildFindingPayload(
  input: ImpactReport,
  findingId: string,
  options: BuildPayloadOptions,
): BuiltPayload {
  if (
    !Number.isSafeInteger(options?.maxPayloadBytes) ||
    options.maxPayloadBytes < 1024 ||
    options.maxPayloadBytes > 65536
  ) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI payload budget is out of range.",
    );
  }
  // The consumption boundary is a validated report (F9): malformed shapes
  // fail typed here instead of crashing on unsafe property access below.
  let report: ImpactReport;
  try {
    report = parseImpactReport(input);
  } catch {
    throw payloadInvalid("AI payload report failed validation.");
  }
  const finding = report.findings.find((entry) => entry.id === findingId);
  if (finding === undefined) {
    throw aiError("E_USAGE", "Finding was not found in the report.");
  }
  assertSafeRelativePath(finding.targetPath);
  if (hasControls(finding.seedId) || hasControls(finding.targetId)) {
    throw payloadInvalid("AI payload contains an unsafe identifier.");
  }

  const v11 = report.schemaVersion === "1.1" ? report : undefined;
  const assessment = v11?.riskAssessments.find(
    (entry) => entry.findingId === finding.id,
  );

  // Permitted evidence (R-B): finding refs + risk-factor IDs that exist as
  // report evidence rows, in report order. Missing finding refs fail.
  const evidenceById = new Map(report.evidence.map((row) => [row.id, row]));
  for (const ref of finding.evidenceRefs) {
    if (!evidenceById.has(ref)) {
      throw payloadInvalid(
        "AI payload evidence reference is missing from the report.",
      );
    }
  }
  const permitted = new Set<string>(finding.evidenceRefs);
  if (assessment !== undefined) {
    for (const factor of assessment.factors) {
      for (const ref of factor.evidenceIds) {
        if (evidenceById.has(ref)) permitted.add(ref);
      }
    }
  }

  let redactedCount = 0;
  const evidence: AiPayload["evidence"] = [];
  const emittedIds = new Set<string>();
  for (const row of report.evidence) {
    if (!permitted.has(row.id) || emittedIds.has(row.id)) continue;
    emittedIds.add(row.id);
    assertSafeRelativePath(row.filePath);
    let specifier: string | undefined;
    if (row.specifier !== undefined) {
      if (hasControls(row.specifier)) {
        throw payloadInvalid("AI payload contains an unsafe specifier.");
      }
      assertFreeTextSafe(row.specifier);
      const redacted = redactSecrets(row.specifier);
      redactedCount += redacted.redactions;
      specifier = redacted.text;
    }
    evidence.push({
      id: row.id,
      kind: row.kind,
      filePath: row.filePath,
      edgeId: row.edgeId,
      certainty: row.certainty,
      confidence: row.confidence,
      ...(row.spanStart !== undefined ? { spanStart: row.spanStart } : {}),
      ...(row.spanEnd !== undefined ? { spanEnd: row.spanEnd } : {}),
      ...(specifier !== undefined && specifier.length > 0 ? { specifier } : {}),
    });
  }

  let coverage: AiPayload["coverage"];
  if (v11 !== undefined && v11.coverage.status !== "not-provided") {
    if (finding.targetType === "symbol") {
      const observation = v11.coverage.symbols.find(
        (entry) => entry.symbolId === finding.targetId,
      );
      if (observation !== undefined) {
        assertSafeRelativePath(observation.path);
        coverage = {
          status: v11.coverage.status,
          observation: {
            kind: "symbol",
            symbolId: observation.symbolId,
            path: observation.path,
            fraction: observation.fraction,
            state: observation.state,
            provenance: observation.provenance,
          },
        };
      }
    } else {
      const observation = v11.coverage.files.find(
        (entry) => entry.path === finding.targetPath,
      );
      if (observation !== undefined) {
        assertSafeRelativePath(observation.path);
        coverage = {
          status: v11.coverage.status,
          observation: {
            kind: "file",
            path: observation.path,
            format: observation.format,
            stale: observation.stale,
            fraction: observation.fraction,
          },
        };
      }
    }
  }

  const gaps: AiPayload["gaps"] = [];
  for (const gap of report.gaps) {
    if (gap.filePath !== finding.targetPath || gaps.length >= MAX_GAPS) continue;
    // Controls anywhere fail closed (F8/R-H), including free-text detail.
    if (hasControls(gap.detail) || hasControls(gap.code)) {
      throw payloadInvalid("AI payload contains unsafe gap text.");
    }
    assertFreeTextSafe(gap.detail);
    const redacted = redactSecrets(gap.detail);
    redactedCount += redacted.redactions;
    gaps.push({ code: gap.code, detail: redacted.text, count: gap.count });
  }

  const omitted: string[] = [];
  const payload: AiPayload = {
    schemaVersion: AI_PAYLOAD_SCHEMA_VERSION,
    report: {
      reportSchemaVersion: report.schemaVersion,
      analysisId: report.scan.analysisId,
      comparison: report.scan.comparison,
    },
    finding: {
      id: finding.id,
      targetType: finding.targetType,
      targetId: finding.targetId,
      targetPath: finding.targetPath,
      classification: finding.classification,
      depth: finding.depth,
      certainty: finding.certainty,
      confidence: finding.confidence,
      seedId: finding.seedId,
    },
    evidence,
    ...(assessment !== undefined
      ? {
          riskAssessment: {
            id: assessment.id,
            score: assessment.score,
            band: assessment.band,
            modelVersion: assessment.modelVersion,
            mode: assessment.mode,
            factors: assessment.factors.map((factor) => ({
              id: factor.id,
              rawValue: factor.rawValue,
              normalized: factor.normalized,
              weight: factor.weight,
              contribution: factor.contribution,
              evidenceIds: [...factor.evidenceIds],
            })),
          },
        }
      : {}),
    recommendations: (v11?.recommendations ?? [])
      .filter((entry) => entry.findingId === finding.id)
      .slice(0, MAX_RECOMMENDATIONS)
      .map((entry) => {
        assertSafeRelativePath(entry.testPath);
        return {
          id: entry.id,
          testPath: entry.testPath,
          tier: entry.tier,
          certainty: entry.certainty,
          confidence: entry.confidence,
          basis: entry.basis,
        };
      }),
    testGaps: (v11?.testGaps ?? [])
      .filter((entry) => entry.findingId === finding.id)
      .map((entry) => ({
        id: entry.id,
        reason: entry.reason,
        coverageState: entry.coverageState,
      })),
    ...(coverage !== undefined ? { coverage } : {}),
    gaps,
    omitted,
  };

  // Deterministic truncation of optional sections only (R-H): essential
  // finding identity and evidence rows are never dropped.
  const stages: readonly (() => void)[] = [
    () => {
      if (payload.recommendations.length > 0) {
        payload.recommendations = [];
        omitted.push("recommendations");
      }
    },
    () => {
      if (payload.testGaps.length > 0) {
        payload.testGaps = [];
        omitted.push("test-gaps");
      }
    },
    () => {
      if (payload.gaps.length > 0) {
        payload.gaps = [];
        omitted.push("gaps");
      }
    },
    () => {
      if (payload.coverage !== undefined) {
        delete payload.coverage;
        omitted.push("coverage");
      }
    },
    () => {
      let stripped = false;
      for (const row of payload.evidence) {
        if (
          row.specifier !== undefined ||
          row.spanStart !== undefined ||
          row.spanEnd !== undefined
        ) {
          delete row.specifier;
          delete row.spanStart;
          delete row.spanEnd;
          stripped = true;
        }
      }
      if (stripped) omitted.push("evidence-optionals");
    },
  ];

  let serialized = JSON.stringify(payload);
  let byteSize = Buffer.byteLength(serialized, "utf8");
  for (const stage of stages) {
    if (byteSize <= options.maxPayloadBytes) break;
    stage();
    serialized = JSON.stringify(payload);
    byteSize = Buffer.byteLength(serialized, "utf8");
  }
  if (byteSize > options.maxPayloadBytes) {
    throw aiError(
      "E_AI_PAYLOAD_LIMIT",
      "AI payload exceeds the configured byte budget.",
    );
  }

  const validated = AiPayloadSchema.safeParse(payload);
  if (!validated.success) {
    throw payloadInvalid("AI payload failed structural validation.");
  }
  // Serialize the validated object (F10): dry-run bytes can never desync
  // from sent bytes if a future schema transform is added.
  const finalSerialized = JSON.stringify(validated.data);
  const finalByteSize = Buffer.byteLength(finalSerialized, "utf8");
  if (finalByteSize > options.maxPayloadBytes) {
    throw aiError(
      "E_AI_PAYLOAD_LIMIT",
      "AI payload exceeds the configured byte budget.",
    );
  }

  return {
    payload: validated.data,
    serialized: finalSerialized,
    byteSize: finalByteSize,
    preview: {
      findingId: finding.id,
      byteSize: finalByteSize,
      sha256: createHash("sha256")
        .update(finalSerialized, "utf8")
        .digest("hex"),
      omitted: [...omitted],
      redactedCount,
      evidenceCount: validated.data.evidence.length,
      recommendationCount: validated.data.recommendations.length,
    },
  };
}
