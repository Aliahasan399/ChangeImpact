import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOpenAiCompatibleProvider,
  type ExplanationRequest,
} from "../src/index.js";

const REQUEST: ExplanationRequest = {
  messages: [{ role: "user", content: "explain finding f1" }],
};

interface ObservedRequest {
  url: string;
  host: string;
  remoteAddress: string | undefined;
  authorization: string | undefined;
}

let server: http.Server | undefined;
let observed: ObservedRequest[] = [];

afterEach(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
  observed = [];
});

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<number> {
  server = http.createServer((req, res) => {
    observed.push({
      url: req.url ?? "",
      host: req.headers.host ?? "",
      remoteAddress: req.socket.remoteAddress,
      authorization: req.headers.authorization,
    });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return address.port;
}

function chatBody(content = "{\"summary\":\"ok\"}"): string {
  return JSON.stringify({
    choices: [
      {
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  });
}

describe("loopback mock-server integration (local kind, real sockets)", () => {
  it("completes a request against a loopback server", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(chatBody());
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "local-model",
    });
    const response = await provider.explain(REQUEST);
    expect(response.content).toBe("{\"summary\":\"ok\"}");
    expect(observed).toHaveLength(1);
    expect(observed[0]?.url).toBe("/v1/chat/completions");
    expect(observed[0]?.authorization).toBeUndefined();
  });

  it("pins the validated address while Host stays the configured hostname", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(chatBody());
    });
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "local",
        baseUrl: `http://model.local:${port}`,
        model: "local-model",
      },
      {
        // Fake DNS: model.local resolves only to loopback (R-C happy path).
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      },
    );
    await provider.explain(REQUEST);
    expect(observed[0]?.remoteAddress).toBe("127.0.0.1");
    expect(observed[0]?.host).toBe(`model.local:${port}`);
  });

  it("accepts the literal hostname localhost via real DNS resolution", async () => {
    // Dual-stack listen (no host): localhost may pin to ::1 or 127.0.0.1
    // depending on OS resolver order; either must reach this server.
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(chatBody());
    });
    await new Promise<void>((resolve) => server?.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://localhost:${port}`,
      model: "m",
    });
    const response = await provider.explain(REQUEST);
    expect(response.finishReason).toBe("stop");
  });

  it("rejects a local endpoint whose DNS escapes loopback", async () => {
    const provider = createOpenAiCompatibleProvider(
      { kind: "local", baseUrl: "http://model.local:9999", model: "m" },
      { lookup: async () => [{ address: "8.8.8.8", family: 4 }] },
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_ENDPOINT_REJECTED",
    });
  });

  it("caps oversized responses while streaming", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(8192));
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
      maxResponseBytes: 2048,
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_RESPONSE_TOO_LARGE",
    });
  });

  it("does not follow redirects", async () => {
    const port = await startServer((req, res) => {
      if (req.url === "/chat/completions") {
        res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(chatBody());
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_ENDPOINT_REJECTED",
    });
    expect(observed.map((entry) => entry.url)).toEqual(["/chat/completions"]);
  });

  it("times out a slow provider", async () => {
    const port = await startServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(chatBody());
      }, 1500);
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
      timeoutMs: 1000,
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_TIMEOUT",
    });
  });

  it("honors caller cancellation", async () => {
    const port = await startServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(chatBody());
      }, 800);
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
    });
    const controller = new AbortController();
    const pending = provider.explain(REQUEST, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: "E_AI_ABORTED" });
  });

  it("maps a socket destroyed mid-response to E_AI_NETWORK", async () => {
    const port = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{\"choices\":[");
      req.socket.destroy();
    });
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
      timeoutMs: 5000,
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_NETWORK",
    });
  });

  it("maps connection refusal to E_AI_NETWORK", async () => {
    const port = await startServer((_req, res) => res.end());
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    const provider = createOpenAiCompatibleProvider({
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      model: "m",
      timeoutMs: 5000,
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_NETWORK",
    });
  });

  it("ignores proxy environment variables", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(chatBody());
    });
    const saved = {
      httpProxy: process.env["HTTP_PROXY"],
      httpsProxy: process.env["HTTPS_PROXY"],
      allProxy: process.env["ALL_PROXY"],
    };
    process.env["HTTP_PROXY"] = "http://127.0.0.1:9";
    process.env["HTTPS_PROXY"] = "http://127.0.0.1:9";
    process.env["ALL_PROXY"] = "http://127.0.0.1:9";
    try {
      const provider = createOpenAiCompatibleProvider({
        kind: "local",
        baseUrl: `http://127.0.0.1:${port}`,
        model: "m",
      });
      const response = await provider.explain(REQUEST);
      expect(response.finishReason).toBe("stop");
    } finally {
      for (const [key, value] of [
        ["HTTP_PROXY", saved.httpProxy],
        ["HTTPS_PROXY", saved.httpsProxy],
        ["ALL_PROXY", saved.allProxy],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
