import type { ImpactReport } from "@changeimpact/report";
import { aiError } from "./errors.js";
import {
  buildAiExplanation,
  type AiExplanationArtifact,
} from "./explanation.js";
import { buildExplainMessages, getExplainPrompt } from "./prompt.js";
import { buildFindingPayload } from "./payload.js";
import type { ExplanationProvider } from "./provider.js";

export interface ExplainFindingOptions {
  /** Consent-bound payload budget in bytes (1024..65536). */
  maxPayloadBytes: number;
  signal?: AbortSignal;
}

/**
 * End-to-end provider explanation for one finding (ADR-032 item 2/7):
 * payload → prompt messages → provider → strict JSON → citation-validated
 * artifact with trusted identity. Consent gating lives in the caller
 * (CLI/P5-5); this function never decides consent and never retries.
 */
export async function explainFindingWithProvider(
  report: ImpactReport,
  findingId: string,
  provider: ExplanationProvider,
  options: ExplainFindingOptions,
): Promise<AiExplanationArtifact> {
  const built = buildFindingPayload(report, findingId, {
    maxPayloadBytes: options.maxPayloadBytes,
  });
  const response = await provider.explain(
    { messages: buildExplainMessages(built.payload) },
    options.signal,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.content);
  } catch {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned malformed JSON content.",
    );
  }
  return buildAiExplanation({
    report,
    payload: built.payload,
    content: parsed,
    providerId: provider.id,
    model: provider.model,
    promptVersion: getExplainPrompt().promptVersion,
  });
}
