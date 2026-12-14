import { isChangeImpactError } from "@changeimpact/core";
import { describe, expect, it } from "vitest";
import {
  classifyAddress,
  endpointIdentityFor,
  parseEndpointUrl,
  parseIpv6Groups,
  resolveEndpoint,
  type EndpointLookup,
} from "../src/index.js";

function lookupReturning(
  addresses: readonly { address: string; family: number }[],
): EndpointLookup {
  return async () => addresses;
}

describe("classifyAddress — IPv4 special-purpose ranges (ADR-032 R-C)", () => {
  const loopback = ["127.0.0.1", "127.5.0.9", "127.255.255.254"];
  const blocked = [
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.127.255.255",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.31.196.1",
    "192.52.193.1",
    "192.88.99.1",
    "192.168.1.1",
    "192.175.48.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
  ];
  const pub = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "100.128.0.1",
    "172.32.0.1",
    "198.20.0.1",
    "223.255.255.0",
  ];

  it("classifies loopback", () => {
    for (const ip of loopback) expect(classifyAddress(ip), ip).toBe("loopback");
  });
  it("blocks every special-purpose range", () => {
    for (const ip of blocked) expect(classifyAddress(ip), ip).toBe("blocked");
  });
  it("accepts ordinary public addresses", () => {
    for (const ip of pub) expect(classifyAddress(ip), ip).toBe("public");
  });
});

describe("classifyAddress — IPv6 special-purpose ranges", () => {
  it("classifies loopback and unspecified", () => {
    expect(classifyAddress("::1")).toBe("loopback");
    expect(classifyAddress("0:0:0:0:0:0:0:1")).toBe("loopback");
    expect(classifyAddress("::")).toBe("blocked");
  });
  it("blocks ULA, link-local, multicast, documentation, tunneling ranges", () => {
    const blocked = [
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "febf::ffff",
      "fec0::1",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "2001:2::1",
      "2001:10::1",
      "2001:1a::1",
      "2001:20::1",
      "2002:7f00:1::1",
      "100::1",
      "64:ff9b::a9fe:a9fe",
      // IPv4-translated ::ffff:0:0:0/96 embeds arbitrary IPv4 (review M2).
      "::ffff:0:7f00:1",
      "::ffff:0:127.0.0.1",
      "::ffff:0:808:808",
      "64:ff9b:1::1",
      "3fff::1",
    ];
    for (const ip of blocked) expect(classifyAddress(ip), ip).toBe("blocked");
  });
  it("accepts ordinary public IPv6", () => {
    expect(classifyAddress("2606:4700:4700::1111")).toBe("public");
    expect(classifyAddress("2001:4860:4860::8888")).toBe("public");
    expect(classifyAddress("2001:4860:4860::8844")).toBe("public");
  });
  it("unwraps IPv4-mapped and IPv4-compatible forms", () => {
    expect(classifyAddress("::ffff:127.0.0.1")).toBe("loopback");
    expect(classifyAddress("::ffff:7f00:1")).toBe("loopback");
    expect(classifyAddress("::ffff:8.8.8.8")).toBe("public");
    expect(classifyAddress("::ffff:a9fe:a9fe")).toBe("blocked");
    expect(classifyAddress("::8.8.8.8")).toBe("public");
    expect(classifyAddress("::a9fe:a9fe")).toBe("blocked");
    // Regression: high-octet embedded IPv4 must not overflow signed 32-bit.
    expect(classifyAddress("::ffff:df00:1")).toBe("public");
    expect(classifyAddress("::ffff:223.0.0.1")).toBe("public");
  });
  it("blocks non-IP input", () => {
    expect(classifyAddress("example.com")).toBe("blocked");
    expect(classifyAddress("999.1.1.1")).toBe("blocked");
    expect(classifyAddress("fe80::1%eth0")).toBe("blocked");
  });
});

describe("parseEndpointUrl — scheme/credential/query rules", () => {
  it("rejects http for remote, accepts https", () => {
    expect(() =>
      parseEndpointUrl("http://api.example.com/v1", "remote"),
    ).toThrowError(expect.objectContaining({ code: "E_AI_ENDPOINT_REJECTED" }));
    expect(parseEndpointUrl("https://api.example.com/v1", "remote").hostname).toBe(
      "api.example.com",
    );
  });
  it("accepts http and https for local", () => {
    expect(parseEndpointUrl("http://127.0.0.1:1234", "local").hostname).toBe(
      "127.0.0.1",
    );
    expect(parseEndpointUrl("https://localhost:8443", "local").hostname).toBe(
      "localhost",
    );
  });
  it("rejects credentials, query, fragment, and other schemes", () => {
    for (const raw of [
      "https://user:pass@api.example.com",
      "https://api.example.com/v1?key=abc",
      "https://api.example.com/v1#frag",
      "ftp://api.example.com",
    ]) {
      expect(
        () => parseEndpointUrl(raw, "remote"),
        raw,
      ).toThrowError(expect.objectContaining({ code: "E_AI_ENDPOINT_REJECTED" }));
    }
  });
  it("rejects port 0 as out of range", () => {
    expect(() =>
      parseEndpointUrl("https://api.example.com:0/v1", "remote"),
    ).toThrowError(expect.objectContaining({ code: "E_AI_ENDPOINT_REJECTED" }));
  });
  it("fails unparseable URLs as provider config", () => {
    expect(() => parseEndpointUrl("not a url", "remote")).toThrowError(
      expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }),
    );
  });
});

describe("parseIpv6Groups — malformed input contract (L6)", () => {
  it("returns null for malformed literals", () => {
    for (const bad of [
      "",
      "1:2:3:4:5:6:7:8:9",
      "::ffff:999.1.1.1",
      "fe80::1%eth0",
      ":::",
      "gggg::1",
      "1::2::3",
      "12345::",
    ]) {
      expect(parseIpv6Groups(bad), bad).toBeNull();
    }
  });
  it("parses embedded dotted-quad tails", () => {
    expect(parseIpv6Groups("::ffff:127.0.0.1")).toEqual([
      0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001,
    ]);
    expect(parseIpv6Groups("1:2:3:4:5:6:127.0.0.1")).toEqual([
      1, 2, 3, 4, 5, 6, 0x7f00, 0x0001,
    ]);
  });
});

describe("endpointIdentityFor", () => {
  it("normalizes origin + path without trailing slash", () => {
    expect(endpointIdentityFor(new URL("https://API.Example.com:443/v1/"))).toBe(
      "https://api.example.com/v1",
    );
    expect(endpointIdentityFor(new URL("https://api.example.com/"))).toBe(
      "https://api.example.com",
    );
    expect(endpointIdentityFor(new URL("http://127.0.0.1:1234/v1"))).toBe(
      "http://127.0.0.1:1234/v1",
    );
  });
});

describe("resolveEndpoint — DNS classification and pinning", () => {
  const remoteUrl = new URL("https://api.example.test/v1");
  const localUrl = new URL("http://model.local:1234/v1");

  it("remote: all-public answers pin the first address", async () => {
    const resolved = await resolveEndpoint(
      remoteUrl,
      "remote",
      lookupReturning([
        { address: "93.184.216.34", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
      ]),
    );
    expect(resolved.pinned).toEqual({ address: "93.184.216.34", family: 4 });
  });
  it("remote: mixed public/private answers reject (rebinding defense)", async () => {
    await expect(
      resolveEndpoint(
        remoteUrl,
        "remote",
        lookupReturning([
          { address: "93.184.216.34", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ]),
      ),
    ).rejects.toMatchObject({ code: "E_AI_ENDPOINT_REJECTED" });
  });
  it("remote: loopback answer rejects", async () => {
    await expect(
      resolveEndpoint(
        remoteUrl,
        "remote",
        lookupReturning([{ address: "127.0.0.1", family: 4 }]),
      ),
    ).rejects.toMatchObject({ code: "E_AI_ENDPOINT_REJECTED" });
  });
  it("local: all-loopback answers pin; any non-loopback rejects", async () => {
    const resolved = await resolveEndpoint(
      localUrl,
      "local",
      lookupReturning([
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ]),
    );
    expect(resolved.pinned.address).toBe("127.0.0.1");
    await expect(
      resolveEndpoint(
        localUrl,
        "local",
        lookupReturning([
          { address: "127.0.0.1", family: 4 },
          { address: "192.168.1.5", family: 4 },
        ]),
      ),
    ).rejects.toMatchObject({ code: "E_AI_ENDPOINT_REJECTED" });
  });
  it("local: IP-literal public address rejects without DNS", async () => {
    await expect(
      resolveEndpoint(new URL("http://8.8.8.8:1234"), "local"),
    ).rejects.toMatchObject({ code: "E_AI_ENDPOINT_REJECTED" });
  });
  it("DNS failure maps to E_AI_NETWORK without leaking details", async () => {
    const failing: EndpointLookup = async () => {
      throw new Error("getaddrinfo ENOTFOUND secret-host.internal");
    };
    const error = await resolveEndpoint(remoteUrl, "remote", failing).catch(
      (caught: unknown) => caught,
    );
    expect(isChangeImpactError(error)).toBe(true);
    if (isChangeImpactError(error)) {
      expect(error.code).toBe("E_AI_NETWORK");
      expect(error.message).not.toContain("secret-host");
    }
  });
  it("empty lookup result maps to E_AI_NETWORK", async () => {
    await expect(
      resolveEndpoint(remoteUrl, "remote", lookupReturning([])),
    ).rejects.toMatchObject({ code: "E_AI_NETWORK" });
  });
  it("family/address mismatch from lookup rejects", async () => {
    await expect(
      resolveEndpoint(
        remoteUrl,
        "remote",
        lookupReturning([{ address: "93.184.216.34", family: 6 }]),
      ),
    ).rejects.toMatchObject({ code: "E_AI_ENDPOINT_REJECTED" });
  });
});
