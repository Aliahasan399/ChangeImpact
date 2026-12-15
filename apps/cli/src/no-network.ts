import http from "node:http";
import https from "node:https";
import { ChangeImpactError } from "@changeimpact/core";

/**
 * Offline guard (ADR-034 R-D/A9): blocks in-process fetch + http/https
 * clients. Local Git subprocesses are unaffected. Scoped claim: direct
 * net/tls/dns socket users are not covered (documented limitation).
 */
export function noNetworkError(): ChangeImpactError {
  return new ChangeImpactError(
    "E_NO_NETWORK",
    "Network access is disabled (--no-network).",
  );
}

export interface NoNetworkGuard {
  restore: () => void;
}

export function installNoNetworkGuard(): NoNetworkGuard {
  const originalFetch = globalThis.fetch;
  const originalHttpRequest = http.request;
  const originalHttpGet = http.get;
  const originalHttpsRequest = https.request;
  const originalHttpsGet = https.get;

  const blockedFetch = async (): Promise<never> => {
    throw noNetworkError();
  };
  const blocked = (): never => {
    throw noNetworkError();
  };

  globalThis.fetch = blockedFetch as typeof fetch;
  http.request = blocked as typeof http.request;
  http.get = blocked as typeof http.get;
  https.request = blocked as typeof https.request;
  https.get = blocked as typeof https.get;

  let restored = false;
  return {
    restore(): void {
      if (restored) return;
      restored = true;
      globalThis.fetch = originalFetch;
      http.request = originalHttpRequest;
      http.get = originalHttpGet;
      https.request = originalHttpsRequest;
      https.get = originalHttpsGet;
    },
  };
}
