import type { ImpactReport } from "@changeimpact/report";
import { z } from "zod";
import { aiError } from "./errors.js";
import type { AiPayload } from "./payload.js";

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

export const ModelContentSchema = z.strictObject({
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
export function buildAiExplanation(
  input: BuildAiExplanationInput,
): AiExplanationArtifact {
  const finding = input.report.findings.find(
    (entry) => entry.id === input.payload.finding.id,
  );
  if (finding === undefined) {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI payload finding is not present in the report.",
    );
  }
  const content = parseModelContent(input.content);
  const permitted = new Set(input.payload.evidence.map((row) => row.id));
  validateCitations(content, permitted);
  return assembleArtifact(input.report, finding.id, {
    provider: input.providerId,
    model: input.model,
    promptVersion: input.promptVersion,
    status: "ai-generated",
  }, content);
}

/** Deterministic serialization for explanation artifacts (2-space JSON). */
export function serializeExplanation(artifact: AiExplanationArtifact): string {
  return `${JSON.stringify(artifact, null, 2)}\n`;
}

/**
 * Deterministic fallback explanation (ADR-032 item 8): built only from
 * report facts — no network, no provider, no invented information.
 */
export function buildFallbackExplanation(
  report: ImpactReport,
  findingId: string,
): AiExplanationArtifact {
  const finding = report.findings.find((entry) => entry.id === findingId);
  if (finding === undefined) {
    throw aiError("E_USAGE", "Finding was not found in the report.");
  }
  const evidenceById = new Map(report.evidence.map((row) => [row.id, row]));
  const rows = finding.evidenceRefs.map((ref) => {
    const row = evidenceById.get(ref);
    if (row === undefined) {
      throw aiError(
        "E_AI_PAYLOAD_INVALID",
        "Finding evidence reference is missing from the report.",
      );
    }
    return row;
  });

  const v11 = report.schemaVersion === "1.1" ? report : undefined;
  const assessment = v11?.riskAssessments.find(
    (entry) => entry.findingId === finding.id,
  );
  const recommendations = (v11?.recommendations ?? []).filter(
    (entry) => entry.findingId === finding.id,
  );
  const testGaps = (v11?.testGaps ?? []).filter(
    (entry) => entry.findingId === finding.id,
  );
  const linkedGaps = report.gaps.filter(
    (gap) => gap.filePath === finding.targetPath,
  );

  const summary = `${finding.classification} ${finding.targetType} ${finding.targetPath} may be affected by this change (depth ${finding.depth}, ${finding.certainty}, confidence ${finding.confidence.toFixed(2)}).`;
  const hops = rows
    .map((row) => `${row.kind} (${row.filePath})`)
    .join(" -> ");
  let mechanism = `Evidence path: ${hops}.`;
  if (v11 === undefined) {
    mechanism += " Test recommendations are not available in report 1.0.";
  } else if (recommendations.length > 0) {
    mechanism += ` Recommended tests: ${recommendations
      .map((entry) => entry.testPath)
      .join(", ")}.`;
  } else {
    mechanism += " No test recommendations map to this finding.";
  }
  if (testGaps.length > 0) {
    mechanism += ` Test gaps: ${testGaps
      .map((gap) => `${gap.reason} (${gap.coverageState})`)
      .join(", ")}.`;
  }
  if (linkedGaps.length > 0) {
    mechanism += ` Related gaps: ${linkedGaps
      .map((gap) => `${gap.code} (${gap.count})`)
      .join(", ")}.`;
  }

  let riskRationale: string;
  const claims: ExplanationClaim[] = rows.map((row) => ({
    text: `${row.kind} in ${row.filePath} (${row.certainty}, confidence ${row.confidence.toFixed(2)})`,
    evidenceIds: [row.id],
  }));
  if (assessment !== undefined) {
    riskRationale = `Risk score ${assessment.score} (${assessment.band}) from ${assessment.modelVersion} (${assessment.mode} model). Factors: ${assessment.factors
      .map((factor) => `${factor.id}=${String(factor.contribution)}`)
      .join(", ")}.`;
    let riskEvidenceId: string | undefined;
    for (const factor of assessment.factors) {
      const present = factor.evidenceIds.find((id) => evidenceById.has(id));
      if (present !== undefined) {
        riskEvidenceId = present;
        break;
      }
    }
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

  return assembleArtifact(report, finding.id, {
    provider: "none",
    model: "none",
    promptVersion: FALLBACK_PROMPT_VERSION,
    status: "deterministic-fallback",
  }, { summary, mechanism, riskRationale, caveats, claims });
}
