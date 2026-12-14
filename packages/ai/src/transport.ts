import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction as NetLookupFunction } from "node:net";
import { aiError } from "./errors.js";
import type { PinnedAddress } from "./endpoint.js";

export interface AiTransportRequest {
  /** Fully built chat-completions URL (already policy-validated). */
  url: URL;
  method: "POST";
  headers: Readonly<Record<string, string>>;
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  /** Validated address the connection must pin to (ADR-032 R-C). */
  pinned: PinnedAddress;
  /** TLS servername: always the configured hostname, never the pinned IP. */
  servername: string;
  /** Test-only CA override seam; production callers never set this. */
  ca?: string | Buffer;
}

export interface AiTransportResponse {
  status: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body: Uint8Array;
}

/**
 * Injectable socket layer. The default implementation uses Node http/https
 * directly: no SDK, no proxy environment handling (Node's http/https never
 * consult proxy variables), no redirects (3xx is returned, never followed),
 * TLS verification always on.
 */
export type AiTransport = (
  request: AiTransportRequest,
) => Promise<AiTransportResponse>;

const CERT_ERROR_PATTERN =
  /CERT|TLS|SSL|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED|ERR_TLS|ERR_SSL/u;

function errorReason(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/u.test(code)) {
      return code;
    }
  }
  return undefined;
}

/**
 * Default transport. Connects to the pinned validated address via a custom
 * `lookup` (honoring both callback shapes; `autoSelectFamily: false` keeps
 * Node on the single-address path), streams the response under a byte cap,
 * and maps failures to typed AI errors with fixed messages.
 */
export const defaultAiTransport: AiTransport = (request) =>
  new Promise<AiTransportResponse>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let callerAborted = false;
    let tooLarge = false;

    const controller = new AbortController();
    const onCallerAbort = (): void => {
      callerAborted = true;
      controller.abort();
    };
    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        reject(aiError("E_AI_ABORTED", "AI provider request was aborted."));
        return;
      }
      request.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);

    const finish = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (request.signal !== undefined) {
        request.signal.removeEventListener("abort", onCallerAbort);
      }
      if (tooLarge) {
        reject(
          aiError(
            "E_AI_RESPONSE_TOO_LARGE",
            "AI provider response exceeded the size limit.",
          ),
        );
        return;
      }
      if (timedOut) {
        reject(
          aiError("E_AI_TIMEOUT", "AI provider request timed out."),
        );
        return;
      }
      if (callerAborted) {
        reject(
          aiError("E_AI_ABORTED", "AI provider request was aborted."),
        );
        return;
      }
      const reason = errorReason(error);
      if (reason !== undefined && CERT_ERROR_PATTERN.test(reason)) {
        reject(
          aiError(
            "E_AI_ENDPOINT_REJECTED",
            "AI provider TLS verification failed.",
            { reason },
          ),
        );
        return;
      }
      reject(
        aiError("E_AI_NETWORK", "AI provider request failed.", {
          ...(reason !== undefined ? { reason } : {}),
        }),
      );
    };

    const isHttps = request.url.protocol === "https:";
    const port =
      request.url.port.length > 0
        ? Number(request.url.port)
        : isHttps
          ? 443
          : 80;
    const pinned = request.pinned;
    const lookup: NetLookupFunction = (_hostname, options, callback) => {
      if (
        typeof options === "object" &&
        options !== null &&
        (options as { all?: unknown }).all === true
      ) {
        (callback as (err: null, addresses: PinnedAddress[]) => void)(null, [
          pinned,
        ]);
        return;
      }
      (
        callback as (
          err: null,
          address: string,
          family: number,
        ) => void
      )(null, pinned.address, pinned.family);
    };

    const options: https.RequestOptions & { autoSelectFamily?: boolean } = {
      protocol: request.url.protocol,
      hostname: request.url.hostname,
      port,
      path: `${request.url.pathname}${request.url.search}`,
      method: request.method,
      headers: { ...request.headers },
      signal: controller.signal,
      autoSelectFamily: false,
      lookup,
      timeout: request.timeoutMs,
    };
    if (isHttps && isIP(request.servername) === 0) {
      options.servername = request.servername;
    }
    if (request.ca !== undefined && isHttps) {
      options.ca = request.ca;
    }

    const onResponse = (response: http.IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > request.maxResponseBytes) {
          tooLarge = true;
          req.destroy();
          finish(undefined);
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (request.signal !== undefined) {
          request.signal.removeEventListener("abort", onCallerAbort);
        }
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      });
      response.on("error", (error) => finish(error));
      response.on("aborted", () => finish(undefined));
    };

    const req = isHttps
      ? https.request(options, onResponse)
      : http.request(options, onResponse);
    req.on("timeout", () => {
      timedOut = true;
      req.destroy();
      finish(undefined);
    });
    req.on("error", (error) => finish(error));
    req.write(request.body);
    req.end();
  });
