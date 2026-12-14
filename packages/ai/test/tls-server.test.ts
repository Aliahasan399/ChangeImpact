import { readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOpenAiCompatibleProvider,
  type ExplanationRequest,
} from "../src/index.js";

const REQUEST: ExplanationRequest = {
  messages: [{ role: "user", content: "explain finding f1" }],
};

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

const CA = fixture("ca.pem");

let servers: https.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  servers = [];
});

async function startTlsServer(
  certName: string,
  keyName: string,
  host: string,
): Promise<number> {
  const server = https.createServer(
    { cert: fixture(certName), key: fixture(keyName) },
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "{\"summary\":\"ok\"}" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    },
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as AddressInfo).port;
}

describe("loopback TLS through the ca seam (ADR-032 R-C/M5)", () => {
  it("validates a DNS-SAN cert while connecting to the pinned IP", async () => {
    const port = await startTlsServer("server.pem", "server-key.pem", "127.0.0.1");
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "local",
        baseUrl: `https://model.local:${port}`,
        model: "m",
      },
      {
        ca: CA,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      },
    );
    const response = await provider.explain(REQUEST);
    expect(response.finishReason).toBe("stop");
  });

  it("rejects a cert whose SAN does not cover the configured hostname", async () => {
    const port = await startTlsServer("wrong.pem", "wrong-key.pem", "127.0.0.1");
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "local",
        baseUrl: `https://model.local:${port}`,
        model: "m",
      },
      {
        ca: CA,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      },
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_ENDPOINT_REJECTED",
    });
  });

  it("rejects an IP-literal host when the cert has no matching IP SAN", async () => {
    const port = await startTlsServer("wrong.pem", "wrong-key.pem", "127.0.0.1");
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "local",
        baseUrl: `https://127.0.0.1:${port}`,
        model: "m",
      },
      { ca: CA },
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_ENDPOINT_REJECTED",
    });
  });

  it("validates an IPv6-literal URL against its IP SAN (L1)", async () => {
    const port = await startTlsServer("server.pem", "server-key.pem", "::1");
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "local",
        baseUrl: `https://[::1]:${port}`,
        model: "m",
      },
      { ca: CA },
    );
    const response = await provider.explain(REQUEST);
    expect(response.finishReason).toBe("stop");
  });
});
