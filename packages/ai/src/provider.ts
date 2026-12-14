import { isChangeImpactError } from "@changeimpact/core";
import { z } from "zod";
import {
  endpointIdentityFor,
  parseEndpointUrl,
  resolveEndpoint,
  type EndpointLookup,
  type ProviderKind,
} from "./endpoint.js";
import { aiError } from "./errors.js";
import {
  defaultAiTransport,
  type AiTransport,
} from "./transport.js";

export type { ProviderKind } from "./endpoint.js";

const MiB = 1024 * 1024;

/**
 * Provider configuration (ADR-032 item 2, R-D). The API key is deliberately
 * NOT part of this schema: it is a runtime-only value read from
 * CHANGEIMPACT_AI_API_KEY by the caller and never serialized.
 */
export const ProviderConfigSchema = z.strictObject({
  kind: z.enum(["remote", "local"]),
  baseUrl: z.string().min(1),
  model: z.string().min(1).max(200),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
  maxResponseBytes: z
    .number()
    .int()
    .min(1_024)
    .max(4 * MiB)
    .default(MiB),
});

export type ProviderConfigInput = z.input<typeof ProviderConfigSchema>;
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export interface ExplanationMessage {
  role: "system" | "user";
  content: string;
}

/** Built only by the ai package (system prompt + payload); see ADR-032 R-G. */
export interface ExplanationRequest {
  messages: ExplanationMessage[];
}

export interface ProviderResponse {
  content: string;
  finishReason: string | null;
}

export interface ExplanationProvider {
  /** Derived identity, e.g. `openai-compatible:remote` (R-D). */
  readonly id: string;
  readonly kind: ProviderKind;
  /** Normalized origin + base path (R-D); contains no credentials/query. */
  readonly endpointIdentity: string;
  readonly model: string;
  explain(
    request: ExplanationRequest,
    signal?: AbortSignal,
  ): Promise<ProviderResponse>;
}

export interface ProviderFactoryOptions {
  /** Runtime-only credential (CHANGEIMPACT_AI_API_KEY). Never persisted. */
  apiKey?: string;
  /** Socket-layer injection for tests; endpoint policy still applies. */
  transport?: AiTransport;
  /** DNS injection for tests / policy checks. */
  lookup?: EndpointLookup;
  /** Test-only CA seam for loopback TLS tests; never set from config. */
  ca?: string | Buffer;
}

/** Derived provider identity (R-D): constant adapter id + kind. */
export function providerIdFor(kind: ProviderKind): string {
  return `openai-compatible:${kind}`;
}

const MAX_REQUEST_BYTES = MiB;
const MAX_MESSAGES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate and rebuild messages as fresh {role, content} objects (M3):
 * caller objects are never serialized verbatim, so extra fields such as
 * tool_calls/name cannot reach the wire, and null entries fail typed.
 */
function validateMessages(request: ExplanationRequest): ExplanationMessage[] {
  const messages: unknown = isRecord(request) ? request.messages : undefined;
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_MESSAGES
  ) {
    throw aiError(
      "E_AI_PAYLOAD_INVALID",
      "AI explanation request has an invalid message list.",
    );
  }
  const sanitized: ExplanationMessage[] = [];
  for (const message of messages) {
    if (
      !isRecord(message) ||
      typeof message["content"] !== "string" ||
      message["content"].length === 0 ||
      (message["role"] !== "system" && message["role"] !== "user")
    ) {
      throw aiError(
        "E_AI_PAYLOAD_INVALID",
        "AI explanation request has an invalid message.",
      );
    }
    sanitized.push({
      role: message["role"],
      content: message["content"],
    });
  }
  return sanitized;
}

function statusError(status: number): never {
  // ADR-032 R-G status table. Bodies are never echoed into errors.
  if (status === 401 || status === 403) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider authentication failed.",
    );
  }
  if (status === 404) {
    throw aiError(
      "E_AI_PROVIDER_UNSUPPORTED",
      "AI provider endpoint or model was not found.",
    );
  }
  if (status === 400) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider rejected the request as configured.",
    );
  }
  if (status === 429 || (status >= 500 && status <= 599)) {
    throw aiError(
      "E_AI_NETWORK",
      "AI provider is unavailable or rate limited.",
    );
  }
  if (status >= 300 && status <= 399) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "AI provider responded with a redirect, which is not followed.",
    );
  }
  throw aiError(
    "E_AI_RESPONSE_INVALID",
    "AI provider returned an unexpected response.",
  );
}

function parseEnvelope(body: Uint8Array): ProviderResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned malformed JSON.",
    );
  }
  if (!isRecord(parsed) || !("choices" in parsed)) {
    throw aiError(
      "E_AI_PROVIDER_UNSUPPORTED",
      "AI provider returned an unsupported response shape.",
    );
  }
  const choices = parsed["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned no completion choices.",
    );
  }
  // Tool/function calls anywhere in the envelope reject (L2), including
  // choices beyond the first, which are otherwise ignored.
  for (const entry of choices) {
    if (isRecord(entry)) {
      const entryMessage: unknown = entry["message"];
      if (
        "tool_calls" in entry ||
        (isRecord(entryMessage) &&
          ("tool_calls" in entryMessage || "function_call" in entryMessage))
      ) {
        throw aiError(
          "E_AI_RESPONSE_INVALID",
          "AI provider returned an unsupported tool-call response.",
        );
      }
    }
  }
  const choice: unknown = choices[0];
  if (!isRecord(choice)) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned a malformed completion choice.",
    );
  }
  const message: unknown = choice["message"];
  if (
    !isRecord(message) ||
    "tool_calls" in message ||
    "function_call" in message
  ) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned an unsupported tool-call response.",
    );
  }
  if (message["refusal"] !== undefined && message["refusal"] !== null) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider refused the explanation request.",
    );
  }
  if (message["role"] !== "assistant") {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned a non-assistant message.",
    );
  }
  const content = message["content"];
  if (
    typeof content !== "string" ||
    content.length === 0 ||
    content.trim().length === 0
  ) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned an empty completion.",
    );
  }
  if (!("finish_reason" in choice)) {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider returned a completion without a finish reason.",
    );
  }
  const finishReason: unknown = choice["finish_reason"];
  if (finishReason === "length") {
    throw aiError(
      "E_AI_RESPONSE_INVALID",
      "AI provider response was truncated.",
    );
  }
  if (
    finishReason !== undefined &&
    finishReason !== null &&
    finishReason !== "stop"
  ) {
    throw aiError(
      "E_AI_PROVIDER_UNSUPPORTED",
      "AI provider returned an unsupported finish reason.",
    );
  }
  return {
    content,
    finishReason: typeof finishReason === "string" ? finishReason : null,
  };
}

async function raceWithTimeout<T>(
  pending: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(aiError("E_AI_TIMEOUT", "AI provider request timed out."));
        }, timeoutMs);
        if (signal !== undefined) {
          onAbort = () => {
            reject(
              aiError("E_AI_ABORTED", "AI provider request was aborted."),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) {
      return Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return undefined;
}

/**
 * Create the OpenAI-compatible adapter serving both kinds (ADR-032 item 2).
 * Remote kind requires a non-empty runtime API key; local kind sends one
 * only when present. No retries: a request can be billed twice, so every
 * failure surfaces typed (item 2).
 */
export function createOpenAiCompatibleProvider(
  configInput: ProviderConfigInput,
  options: ProviderFactoryOptions = {},
): ExplanationProvider {
  const parsed = ProviderConfigSchema.safeParse(configInput);
  if (!parsed.success) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider configuration is invalid.",
    );
  }
  const config = parsed.data;
  // Keys are validated here, never echoed: whitespace/control-bearing
  // values fail as config instead of reaching header construction (M1).
  let apiKey: string | undefined;
  if (options.apiKey !== undefined) {
    // Empty string means absent (env normalization); non-strings and
    // whitespace/control-bearing values fail typed, never raw (P5-1 R-M1).
    if (typeof options.apiKey !== "string") {
      throw aiError(
        "E_AI_PROVIDER_CONFIG",
        "AI provider API key is invalid.",
      );
    }
    if (options.apiKey.length > 0) {
      const invalidKey = [...options.apiKey].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code <= 0x20 || code === 0x7f;
      });
      if (invalidKey) {
        throw aiError(
          "E_AI_PROVIDER_CONFIG",
          "AI provider API key contains invalid characters.",
        );
      }
      apiKey = options.apiKey;
    }
  }
  if (config.kind === "remote" && apiKey === undefined) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "Remote AI provider requires an API key.",
    );
  }
  const baseUrl = parseEndpointUrl(config.baseUrl, config.kind);
  const basePath = baseUrl.pathname.replace(/\/+$/u, "");
  const requestUrl = new URL(
    `${baseUrl.origin}${basePath}/chat/completions`,
  );
  const transport = options.transport ?? defaultAiTransport;
  const kind: ProviderKind = config.kind;

  return {
    id: providerIdFor(kind),
    kind,
    endpointIdentity: endpointIdentityFor(baseUrl),
    model: config.model,
    async explain(
      request: ExplanationRequest,
      signal?: AbortSignal,
    ): Promise<ProviderResponse> {
      const abortedNow = (): boolean => signal?.aborted === true;
      if (abortedNow()) {
        throw aiError("E_AI_ABORTED", "AI provider request was aborted.");
      }
      const messages = validateMessages(request);
      const body = JSON.stringify({
        model: config.model,
        messages,
        temperature: 0,
        stream: false,
      });
      if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
        throw aiError(
          "E_AI_PAYLOAD_LIMIT",
          "AI explanation request exceeds the request size limit.",
        );
      }
      // Per-request resolution + classification + pinning (R-C). Runs even
      // with an injected transport: injection replaces only the socket.
      // Bounded by the same overall timeout/abort (L4): a hung lookup must
      // not hang explain forever.
      const resolved = await raceWithTimeout(
        resolveEndpoint(requestUrl, kind, options.lookup),
        config.timeoutMs,
        signal,
      );
      if (abortedNow()) {
        throw aiError("E_AI_ABORTED", "AI provider request was aborted.");
      }
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (apiKey !== undefined) {
        headers["authorization"] = `Bearer ${apiKey}`;
      }
      let response;
      try {
        response = await transport({
          url: requestUrl,
          method: "POST",
          headers,
          body,
          timeoutMs: config.timeoutMs,
          maxResponseBytes: config.maxResponseBytes,
          pinned: resolved.pinned,
          servername: resolved.hostname,
          ...(signal !== undefined ? { signal } : {}),
          ...(options.ca !== undefined ? { ca: options.ca } : {}),
        });
      } catch (error) {
        if (isChangeImpactError(error)) {
          throw error;
        }
        if (abortedNow()) {
          throw aiError("E_AI_ABORTED", "AI provider request was aborted.");
        }
        throw aiError("E_AI_NETWORK", "AI provider request failed.");
      }
      if (response.body.length > config.maxResponseBytes) {
        throw aiError(
          "E_AI_RESPONSE_TOO_LARGE",
          "AI provider response exceeded the size limit.",
        );
      }
      if (response.status !== 200) {
        statusError(response.status);
      }
      const contentType = headerValue(response.headers, "content-type");
      if (
        contentType !== undefined &&
        !contentType.toLowerCase().includes("json")
      ) {
        throw aiError(
          "E_AI_RESPONSE_INVALID",
          "AI provider returned a non-JSON response.",
        );
      }
      return parseEnvelope(response.body);
    },
  };
}
