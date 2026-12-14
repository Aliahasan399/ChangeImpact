import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { aiError } from "./errors.js";

export type ProviderKind = "remote" | "local";

export interface PinnedAddress {
  address: string;
  family: number;
}

/** Injectable DNS boundary: resolve a hostname to all of its addresses. */
export type EndpointLookup = (
  hostname: string,
) => Promise<readonly PinnedAddress[]>;

function defaultLookup(hostname: string): Promise<PinnedAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(
        addresses.map((entry) => ({
          address: entry.address,
          family: entry.family,
        })),
      );
    });
  });
}

/** Strip the brackets WHATWG URL keeps around IPv6 literals. */
export function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * Parse and policy-check a configured base URL (ADR-032 item 4).
 * Unparseable input fails E_AI_PROVIDER_CONFIG; scheme/credential/query/
 * fragment policy failures fail E_AI_ENDPOINT_REJECTED. DNS classification
 * deliberately does not happen here — it runs per request (R-C).
 */
export function parseEndpointUrl(raw: string, kind: ProviderKind): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider base URL is not a valid URL.",
    );
  }
  if (url.hostname.length === 0) {
    throw aiError(
      "E_AI_PROVIDER_CONFIG",
      "AI provider base URL has no host.",
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "AI provider base URL must not contain credentials.",
    );
  }
  if (url.search.length > 0) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "AI provider base URL must not contain a query string.",
    );
  }
  if (url.hash.length > 0) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "AI provider base URL must not contain a fragment.",
    );
  }
  if (url.port.length > 0) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw aiError(
        "E_AI_ENDPOINT_REJECTED",
        "AI provider base URL port is out of range.",
      );
    }
  }
  if (kind === "remote" && url.protocol !== "https:") {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "Remote AI provider endpoints must use https.",
    );
  }
  if (kind === "local" && url.protocol !== "http:" && url.protocol !== "https:") {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "Local AI provider endpoints must use http or https.",
    );
  }
  return url;
}

/** Normalized consent identity: origin + base path, no trailing slash. */
export function endpointIdentityFor(url: URL): string {
  const path = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${path}`;
}

// --- IP classification (ADR-032 R-C: negation of IANA special-purpose) ---

export type AddressClass = "loopback" | "public" | "blocked";

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function ipv4InCidr(value: number, base: number, prefix: number): boolean {
  const shift = 32 - prefix;
  return Math.floor(value / 2 ** shift) === Math.floor(base / 2 ** shift);
}

/** [network, prefixLength] IPv4 ranges that are never public destinations. */
const BLOCKED_IPV4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const BLOCKED_IPV4_RANGES: readonly (readonly [number, number])[] =
  BLOCKED_IPV4.map(([base, prefix]) => {
    const value = ipv4ToInt(base);
    // Literals above are constants; a null here is a programming error.
    if (value === null) throw new Error(`bad built-in IPv4 range ${base}`);
    return [value, prefix] as const;
  });

function classifyIpv4(value: number): AddressClass {
  const firstOctet = Math.floor(value / 2 ** 24);
  if (firstOctet === 127) return "loopback";
  for (const [base, prefix] of BLOCKED_IPV4_RANGES) {
    if (ipv4InCidr(value, base, prefix)) return "blocked";
  }
  return "public";
}

/** Parse an IPv6 literal into eight 16-bit groups; null when malformed. */
export function parseIpv6Groups(ip: string): number[] | null {
  if (ip.length === 0 || ip.includes("%")) return null;
  let text = ip.toLowerCase();
  // Embedded dotted-quad tail, e.g. ::ffff:127.0.0.1.
  let embedded: number[] = [];
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = ipv4ToInt(text.slice(lastColon + 1));
    if (v4 === null) return null;
    embedded = [Math.floor(v4 / 65536), v4 % 65536];
    text = text.slice(0, lastColon);
    if (text.endsWith(":")) text = `${text}:`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const groups: number[] = [];
    for (const piece of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/u.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };
  const left = parseSide(halves[0] ?? "");
  if (left === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const right = parseSide(halves[1] ?? "");
    if (right === null) return null;
    const missing = 8 - left.length - right.length - embedded.length;
    if (missing < 0) return null;
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  } else {
    groups = left;
  }
  groups = [...groups, ...embedded];
  if (groups.length !== 8) return null;
  return groups;
}

function groupsToBigInt(groups: readonly number[]): bigint {
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

/** [network, prefixLength] IPv6 ranges that are never public destinations. */
const BLOCKED_IPV6_LITERAL: readonly (readonly [string, number])[] = [
  // IPv4-translated ::ffff:0:0:0/96 embeds arbitrary IPv4 like NAT64 (M2).
  ["::ffff:0:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2001:10::", 28],
  ["2001:20::", 28],
  ["2002::", 16],
  ["3fff::", 20],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

const BLOCKED_IPV6_RANGES: readonly (readonly [bigint, number])[] =
  BLOCKED_IPV6_LITERAL.map(([base, prefix]) => {
    const groups = parseIpv6Groups(base);
    if (groups === null) throw new Error(`bad built-in IPv6 range ${base}`);
    return [groupsToBigInt(groups), prefix] as const;
  });

function classifyIpv6(groups: readonly number[]): AddressClass {
  const isZero = (index: number): boolean => groups[index] === 0;
  // Exact :: (unspecified) and ::1 (loopback).
  if (groups.every((g) => g === 0)) return "blocked";
  if (
    groups[7] === 1 &&
    groups.slice(0, 7).every((g) => g === 0)
  ) {
    return "loopback";
  }
  // IPv4-mapped ::ffff:a.b.c.d — classify by the embedded IPv4 address.
  if (
    isZero(0) && isZero(1) && isZero(2) && isZero(3) && isZero(4) &&
    groups[5] === 0xffff
  ) {
    // Multiplication, not <<16: the latter overflows signed 32-bit.
    const v4 = (groups[6] ?? 0) * 65536 + (groups[7] ?? 0);
    return classifyIpv4(v4);
  }
  // IPv4-compatible ::a.b.c.d (deprecated) — same unwrapping, except the
  // exact :: and ::1 handled above.
  if (groups.slice(0, 6).every((g) => g === 0)) {
    const v4 = (groups[6] ?? 0) * 65536 + (groups[7] ?? 0);
    return classifyIpv4(v4);
  }
  const value = groupsToBigInt(groups);
  for (const [base, prefix] of BLOCKED_IPV6_RANGES) {
    const shift = BigInt(128 - prefix);
    if ((value >> shift) === (base >> shift)) return "blocked";
  }
  return "public";
}

/**
 * Classify one IP literal (v4, v6, mapped, or compatible) as loopback,
 * public, or blocked for remote destinations. Non-IP input is blocked.
 */
export function classifyAddress(ip: string): AddressClass {
  const version = isIP(ip);
  if (version === 4) {
    const value = ipv4ToInt(ip);
    return value === null ? "blocked" : classifyIpv4(value);
  }
  if (version === 6) {
    const groups = parseIpv6Groups(ip);
    return groups === null ? "blocked" : classifyIpv6(groups);
  }
  return "blocked";
}

export interface ResolvedEndpoint {
  url: URL;
  hostname: string;
  /** The single validated address the transport must connect to. */
  pinned: PinnedAddress;
  addresses: readonly PinnedAddress[];
}

/**
 * Resolve and classify the endpoint destination (ADR-032 item 4 / R-C).
 * Every resolved address must satisfy the kind policy; the first validated
 * address is returned for pinning. Runs per request — never cached.
 */
export async function resolveEndpoint(
  url: URL,
  kind: ProviderKind,
  lookup: EndpointLookup = defaultLookup,
): Promise<ResolvedEndpoint> {
  const hostname = stripIpv6Brackets(url.hostname);
  let addresses: readonly PinnedAddress[];
  if (isIP(hostname) !== 0) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch {
      throw aiError(
        "E_AI_NETWORK",
        "AI provider hostname could not be resolved.",
      );
    }
    if (addresses.length === 0) {
      throw aiError(
        "E_AI_NETWORK",
        "AI provider hostname could not be resolved.",
      );
    }
  }
  const invalid = addresses.some(
    (entry) => isIP(entry.address) === 0 || isIP(entry.address) !== entry.family,
  );
  if (invalid) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "AI provider endpoint resolved to an invalid address.",
    );
  }
  if (kind === "remote") {
    if (addresses.some((entry) => classifyAddress(entry.address) !== "public")) {
      throw aiError(
        "E_AI_ENDPOINT_REJECTED",
        "Remote AI provider endpoint resolves to a non-public address.",
      );
    }
  } else if (
    addresses.some((entry) => classifyAddress(entry.address) !== "loopback")
  ) {
    throw aiError(
      "E_AI_ENDPOINT_REJECTED",
      "Local AI provider endpoint must resolve only to loopback addresses.",
    );
  }
  const first = addresses[0];
  if (first === undefined) {
    throw aiError(
      "E_AI_NETWORK",
      "AI provider hostname could not be resolved.",
    );
  }
  return { url, hostname, pinned: first, addresses };
}
