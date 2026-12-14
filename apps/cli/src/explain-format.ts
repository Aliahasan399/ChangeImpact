import type { AiExplanationArtifact, PayloadPreview } from "@changeimpact/ai";
import { sanitizeTerminal } from "./format.js";

/**
 * Terminal rendering for explanation artifacts and dry-run previews.
 * All report/model-controlled text passes sanitizeTerminal (ADR-032 R-I
 * per-status labels; P5-5 terminal safety).
 */
export function formatExplanationText(artifact: AiExplanationArtifact): string {
  const label =
    artifact.status === "ai-generated"
      ? "AI-generated explanation — non-authoritative."
      : "Deterministic explanation (no AI involved).";
  const lines: string[] = [
    label,
    `Finding: ${artifact.findingId}`,
    `Report: schema ${artifact.report.reportSchemaVersion}, analysis ${artifact.report.analysisId}`,
  ];
  if (artifact.status === "ai-generated") {
    lines.push(`Provider: ${artifact.provider} (${artifact.model})`);
    lines.push(`Prompt: ${artifact.promptVersion}`);
  } else {
    lines.push("Provider: none (deterministic fallback)");
  }
  lines.push(
    "",
    `Summary: ${artifact.summary}`,
    "",
    `Mechanism: ${artifact.mechanism}`,
    "",
    `Risk rationale: ${artifact.riskRationale}`,
    "",
    "Caveats:",
    ...artifact.caveats.map((caveat) => `- ${caveat}`),
    "",
    "Claims:",
    ...artifact.claims.map(
      (claim) => `- ${claim.text} [${claim.evidenceIds.join(", ")}]`,
    ),
    "",
    `Citations: ${artifact.citations.map((c) => c.evidenceId).join(", ")}`,
  );
  return sanitizeTerminal(`${lines.join("\n")}\n`);
}

export interface DryRunIdentityLines {
  providerLine: string;
  endpointLine: string;
  modelLine: string;
}

export function formatDryRunPreview(
  preview: PayloadPreview,
  payloadSerialized: string,
  budgetBytes: number,
  identity: DryRunIdentityLines,
): string {
  let prettyPayload = payloadSerialized;
  try {
    prettyPayload = JSON.stringify(JSON.parse(payloadSerialized), null, 2);
  } catch {
    // Payload is builder-serialized JSON; fall back to compact form.
  }
  const lines = [
    "Dry run — no provider request was made.",
    identity.providerLine,
    identity.endpointLine,
    identity.modelLine,
    `Payload bytes: ${preview.byteSize} (budget ${budgetBytes})`,
    `SHA-256: ${preview.sha256}`,
    `Evidence rows: ${preview.evidenceCount}  Recommendations: ${preview.recommendationCount}`,
    `Redacted: ${preview.redactedCount}`,
    `Omitted: ${preview.omitted.length > 0 ? preview.omitted.join(", ") : "none"}`,
    "Payload:",
    prettyPayload,
  ];
  return sanitizeTerminal(`${lines.join("\n")}\n`);
}
