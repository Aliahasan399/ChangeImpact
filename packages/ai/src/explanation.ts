import {
  parseImpactReport,
  type ImpactReport,
} from "@changeimpact/report";
import { z } from "zod";
import { aiError } from "./errors.js";
import {
  assertSafeRelativePath,
  type AiPayload,
} from "./payload.js";
import { getExplainPrompt } from "./prompt.js";

/**
 * Evidence-only explanation contract (ADR-032 items 7/8, R-I/R-M).
 * The model returns content only; trusted identity (finding, provider,
 * model, prompt) is attached by this module from the validated report.
 * Citation validation proves a referenced ID exists in the payload — it
 * does not prove the model's sentence is true (honesty clause, R-I).
 */

export const AI_EXPLANATION_SCHEMA_VERSION = "ai-explanation@1.0";
export const FALLBACK_PROMPT_VERSION = "fallback@1.0";

const MAX_CONTENT_BYTES = 16 * 1024;

function nonBlank(max: number): z.ZodString {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim().length > 0, {
      message: "must not be blank",
    });
}

export const ModelContentSchema = z.strictObject({
  summary: nonBlank(1000),
  mechanism: nonBlank(2000),
  riskRationale: nonBlank(1000),
  caveats: z.array(nonBlank(200)).max(5),
  claims: z
    .array(
      z.strictObject({
        text: nonBlank(500),
        evidenceIds: z.array(z.string().min(1)).min(1).max(5),
      }),
    )
    .min(1)
    .max(10),
});

export type ModelContent = z.infer<typeof ModelContentSchema>;

export const AiExplanationArtifactSchema = z.strictObject({
  schemaVersion: z.literal(AI_EXPLANATION_SCHEMA_VERSION),
  report: z.strictObject({
    analysisId: z.string().regex(/^[a-f0-9]{64}$/u),
    reportSchemaVersion: z.enum(["1.0", "1.1"]),
  }),
  findingId: z.string().min(1),
  status: z.enum(["ai-generated", "deterministic-fallback"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  promptVersion: z.string().min(1),
  summary: z.string().min(1).max(1000),
  mechanism: z.string().min(1).max(2000),
  riskRationale: z.string().min(1).max(1000),
  caveats: z.array(z.string().min(1).max(200)).max(5),
  claims: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(500),
        evidenceIds: z.array(z.string().min(1)).min(1).max(5),
      }),
    )
    .min(1)
    .max(10),
  citations: z.array(
    z.strictObject({
      evidenceId: z.string().min(1),
      purpose: z.literal("claim"),
    }),
  ),
});

export type AiExplanationArtifact = z.infer<
  typeof AiExplanationArtifactSchema
>;
export type ExplanationClaim = AiExplanationArtifact["claims"][number];

const CONTROL_TEST_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const FORBIDDEN_SUBSTRINGS = [
  "<script",
  "<iframe",
  "<svg",
  "<math",
  "<object",
  "<embed",
  "javascript:",
  "data:text/html",
] as const;

function assertTextPolicy(text: string): void {
  if (CONTROL_TEST_RE.test(text)) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI explanation contains control characters.",
    );
  }
  const lowered = text.toLowerCase();
  if (FORBIDDEN_SUBSTRINGS.some((needle) => lowered.includes(needle))) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI explanation contains forbidden markup.",
    );
  }
}

export function parseModelContent(value: unknown): ModelContent {
  const parsed = ModelContentSchema.safeParse(value);
  if (!parsed.success) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned content that does not match the explanation schema.",
    );
  }
  if (Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > MAX_CONTENT_BYTES) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned oversized explanation content.",
    );
  }
  assertTextPolicy(parsed.data.summary);
  assertTextPolicy(parsed.data.mechanism);
  assertTextPolicy(parsed.data.riskRationale);
  for (const caveat of parsed.data.caveats) assertTextPolicy(caveat);
  for (const claim of parsed.data.claims) assertTextPolicy(claim.text);
  return parsed.data;
}

function citationInvalid(): Error {
  return aiError(
    "E_AI_CITATION_INVALID",
    "AI explanation cites evidence that was not supplied for this finding.",
  );
}

/** Validate claim citations against the payload-sent evidence set (R-B/R-I). */
export function validateCitations(
  content: ModelContent,
  permittedIds: ReadonlySet<string>,
): AiExplanationArtifact["citations"] {
  const cited = new Set<string>();
  for (const claim of content.claims) {
    const seen = new Set<string>();
    for (const evidenceId of claim.evidenceIds) {
      if (seen.has(evidenceId) || !permittedIds.has(evidenceId)) {
        throw citationInvalid();
      }
      seen.add(evidenceId);
      cited.add(evidenceId);
    }
  }
  return [...cited]
    .sort()
    .map((evidenceId) => ({ evidenceId, purpose: "claim" as const }));
}

function deriveCitations(
  claims: ExplanationClaim[],
): AiExplanationArtifact["citations"] {
  const cited = new Set<string>();
  for (const claim of claims) {
    for (const evidenceId of claim.evidenceIds) cited.add(evidenceId);
  }
  return [...cited]
    .sort()
    .map((evidenceId) => ({ evidenceId, purpose: "claim" as const }));
}

interface ArtifactIdentity {
  provider: string;
  model: string;
  promptVersion: string;
  status: "ai-generated" | "deterministic-fallback";
}

function assembleArtifact(
  report: ImpactReport,
  findingId: string,
  identity: ArtifactIdentity,
  content: ModelContent,
): AiExplanationArtifact {
  const artifact: AiExplanationArtifact = {
    schemaVersion: AI_EXPLANATION_SCHEMA_VERSION,
    report: {
      analysisId: report.scan.analysisId,
      reportSchemaVersion: report.schemaVersion,
    },
    findingId,
    status: identity.status,
    provider: identity.provider,
    model: identity.model,
    promptVersion: identity.promptVersion,
    summary: content.summary,
    mechanism: content.mechanism,
    riskRationale: content.riskRationale,
    caveats: content.caveats,
    claims: content.claims,
    citations: deriveCitations(content.claims),
  };
  const validated = AiExplanationArtifactSchema.safeParse(artifact);
  if (!validated.success) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI explanation failed structural validation.",
    );
  }
  return validated.data;
}

export interface BuildAiExplanationInput {
  report: ImpactReport;
  payload: AiPayload;
  /** Raw model output (already JSON-parsed by the caller). */
  content: unknown;
  providerId: string;
  model: string;
  promptVersion: string;
}

/**
 * Validate provider content and wrap it with trusted identity. The finding
 * always comes from the payload/report — the model cannot choose it.
 */
function parseReportOrPayloadInvalid(report: ImpactReport): ImpactReport {
  try {
    return parseImpactReport(report);
  } catch {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI payload report failed validation.",
    );
  }
}

export function buildAiExplanation(
  input: BuildAiExplanationInput,
): AiExplanationArtifact {
  const report = parseReportOrPayloadInvalid(input.report);
  const finding = report.findings.find(
    (entry) => entry.id === input.payload.finding.id,
  );
  if (finding === undefined) {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI payload finding is not present in the report.",
    );
  }
  // Defense in depth (finding 5): the payload must be this report's own
  // finding/evidence, never a fabricated look-alike.
  if (
    input.payload.finding.targetPath !== finding.targetPath ||
    input.payload.finding.targetId !== finding.targetId
  ) {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI payload finding does not match the report finding.",
    );
  }
  const reportEvidenceIds = new Set(report.evidence.map((row) => row.id));
  if (
    input.payload.evidence.some((row) => !reportEvidenceIds.has(row.id))
  ) {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI payload evidence is not present in the report.",
    );
  }
  if (input.promptVersion !== getExplainPrompt().promptVersion) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI explanation prompt version does not match the registry.",
    );
  }
  const content = parseModelContent(input.content);
  const permitted = new Set(input.payload.evidence.map((row) => row.id));
  validateCitations(content, permitted);
  return assembleArtifact(report, finding.id, {
    provider: input.providerId,
    model: input.model,
    promptVersion: input.promptVersion,
    status: "ai-generated",
  }, content);
}

/**
 * Deterministic serialization for explanation artifacts (2-space JSON).
 * Re-parsing first pins key order to the schema (finding 9): a
 * hand-shuffled input object serializes identically to a builder output.
 */
export function serializeExplanation(artifact: AiExplanationArtifact): string {
  const validated = AiExplanationArtifactSchema.safeParse(artifact);
  if (!validated.success) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI explanation failed structural validation.",
    );
  }
  return `${JSON.stringify(validated.data, null, 2)}\n`;
}

/**
 * Deterministic fallback explanation (ADR-032 item 8): built only from
 * report facts — no network, no provider, no invented information.
 */
function fitPath(
  template: (path: string) => string,
  path: string,
  max: number,
): string {
  const full = template(path);
  if (full.length <= max) return full;
  const overhead = full.length - path.length;
  const available = Math.max(0, max - overhead - 1);
  return template(`${path.slice(0, available)}…`);
}

function cappedList(items: readonly string[], cap: number): string {
  const shown = items.slice(0, cap);
  const extra = items.length - shown.length;
  const joined = shown.join(", ");
  return extra > 0 ? `${joined} (+${extra} more)` : joined;
}

export function buildFallbackExplanation(
  input: ImpactReport,
  findingId: string,
): AiExplanationArtifact {
  const report = parseReportOrPayloadInvalid(input);
  const finding = report.findings.find((entry) => entry.id === findingId);
  if (finding === undefined) {
    throw aiError("E_USAGE", "Finding was not found in the report.");
  }
  // Same path policy as the payload builder (final-review LOW-2): the
  // fallback never emits unsafe paths even for forged reports.
  assertSafeRelativePath(finding.targetPath);
  const evidenceById = new Map(report.evidence.map((row) => [row.id, row]));
  const rows = finding.evidenceRefs.map((ref) => {
    const row = evidenceById.get(ref);
    if (row === undefined) {
      throw aiError(
        "E_AI_PAYLOAD_INVALID",
        "Finding evidence reference is missing from the report.",
      );
    }
    assertSafeRelativePath(row.filePath);
    return row;
  });

  const v11 = report.schemaVersion === "1.1" ? report : undefined;
  const assessment = v11?.riskAssessments.find(
    (entry) => entry.findingId === finding.id,
  );
  const recommendations = (v11?.recommendations ?? [])
    .filter((entry) => entry.findingId === finding.id)
    .map((entry) => {
      assertSafeRelativePath(entry.testPath);
      return entry;
    });
  const testGaps = (v11?.testGaps ?? []).filter(
    (entry) => entry.findingId === finding.id,
  );
  const linkedGaps = report.gaps.filter(
    (gap) => gap.filePath === finding.targetPath,
  );

  // Bounds by construction (finding 1): claims cap at 10 total — reserve
  // one slot for the risk claim when it will exist, cap hop claims at the
  // remainder, and record the omission in the mechanism text. R-I's
  // one-claim-per-hop and the ≤10 cap are jointly satisfiable only this way.
  let riskEvidenceId: string | undefined;
  if (assessment !== undefined) {
    for (const factor of assessment.factors) {
      const present = factor.evidenceIds.find((id) => evidenceById.has(id));
      if (present !== undefined) {
        riskEvidenceId = present;
        break;
      }
    }
  }
  const hopLimit = riskEvidenceId !== undefined ? 9 : 10;
  const shownRows = rows.slice(0, hopLimit);
  const omittedHops = rows.length - shownRows.length;

  const summary = fitPath(
    (p) =>
      `${finding.classification} ${finding.targetType} ${p} may be affected by this change (depth ${finding.depth}, ${finding.certainty}, confidence ${finding.confidence.toFixed(2)}).`,
    finding.targetPath,
    1000,
  );
  const hopStrings = shownRows.map((row) => `${row.kind} (${row.filePath})`);
  if (omittedHops > 0) hopStrings.push(`(+${omittedHops} more hops)`);
  let mechanism = `Evidence path: ${hopStrings.join(" -> ")}.`;
  if (v11 === undefined) {
    mechanism += " Test recommendations are not available in report 1.0.";
  } else if (recommendations.length > 0) {
    mechanism += ` Recommended tests: ${cappedList(
      recommendations.map((entry) => entry.testPath),
      5,
    )}.`;
  } else {
    mechanism += " No test recommendations map to this finding.";
  }
  if (testGaps.length > 0) {
    mechanism += ` Test gaps: ${cappedList(
      testGaps.map((gap) => `${gap.reason} (${gap.coverageState})`),
      5,
    )}.`;
  }
  // Coverage sentence (finding 3): observation or explicit unavailable.
  if (v11 === undefined) {
    mechanism += " Coverage is not available in report 1.0.";
  } else if (finding.targetType === "symbol") {
    const observation = v11.coverage.symbols.find(
      (entry) => entry.symbolId === finding.targetId,
    );
    mechanism +=
      observation === undefined
        ? " No coverage observation maps to this finding."
        : ` Coverage: ${observation.state} (fraction ${observation.fraction === null ? "unknown" : observation.fraction}).`;
  } else {
    const observation = v11.coverage.files.find(
      (entry) => entry.path === finding.targetPath,
    );
    mechanism +=
      observation === undefined
        ? " No coverage observation maps to this finding."
        : ` Coverage ${observation.format}${observation.stale ? " (stale)" : ""} (fraction ${observation.fraction === null ? "unknown" : observation.fraction}).`;
  }
  if (linkedGaps.length > 0) {
    mechanism += ` Related gaps: ${cappedList(
      linkedGaps.map((gap) => `${gap.code} (${gap.count})`),
      5,
    )}.`;
  }
  if (mechanism.length > 2000) {
    mechanism = `${mechanism.slice(0, 1997)}...`;
  }

  let riskRationale: string;
  const claims: ExplanationClaim[] = shownRows.map((row) => ({
    text: fitPath(
      (p) =>
        `${row.kind} in ${p} (${row.certainty}, confidence ${row.confidence.toFixed(2)})`,
      row.filePath,
      500,
    ),
    evidenceIds: [row.id],
  }));
  if (assessment !== undefined) {
    riskRationale = `Risk score ${assessment.score} (${assessment.band}) from ${assessment.modelVersion} (${assessment.mode} model). Factors: ${assessment.factors
      .map((factor) => `${factor.id}=${String(factor.contribution)}`)
      .join(", ")}.`;
    if (riskEvidenceId !== undefined) {
      claims.push({
        text: `Risk assessment ${assessment.band} (${assessment.score}) from ${assessment.modelVersion}.`,
        evidenceIds: [riskEvidenceId],
      });
    }
  } else {
    riskRationale =
      "No risk assessment is available for this finding in this report.";
  }

  const caveats = [
    "Static analysis identifies relationships that may be affected; it does not prove runtime execution.",
    "Certainty, confidence, and risk values come from deterministic analysis; this text adds no new facts.",
  ];
  if (assessment === undefined) {
    caveats.push("Risk factors are unavailable for this finding.");
  }

  // Fallback text passes the same control/markup policy as model output
  // (LOW-2), reported as a payload failure rather than a provider one.
  for (const text of [
    summary,
    mechanism,
    riskRationale,
    ...caveats,
    ...claims.map((claim) => claim.text),
  ]) {
    try {
      assertTextPolicy(text);
    } catch {
      throw aiError(
        "E_AI_PAYLOAD_INVALID",
        "Fallback explanation contains unsafe text.",
      );
    }
  }

  return assembleArtifact(report, finding.id, {
    provider: "none",
    model: "none",
    promptVersion: FALLBACK_PROMPT_VERSION,
    status: "deterministic-fallback",
  }, { summary, mechanism, riskRationale, caveats, claims });
}
