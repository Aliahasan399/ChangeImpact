import { isChangeImpactError } from "@changeimpact/core";
import { describe, expect, it } from "vitest";
import {
  createOpenAiCompatibleProvider,
  providerIdFor,
  type AiTransport,
  type AiTransportRequest,
  type ExplanationRequest,
} from "../src/index.js";

const REQUEST: ExplanationRequest = {
  messages: [
    { role: "system", content: "explain only" },
    { role: "user", content: "{\"finding\":\"f1\"}" },
  ],
};

const PUBLIC_LOOKUP = async () => [{ address: "93.184.216.34", family: 4 }];

function okTransport(captured: AiTransportRequest[]): AiTransport {
  return async (request) => {
    captured.push(request);
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "{\"summary\":\"ok\"}" },
              finish_reason: "stop",
            },
          ],
        }),
        "utf8",
      ),
    };
  };
}

function remoteProvider(
  transport: AiTransport,
  extra: { lookup?: typeof PUBLIC_LOOKUP; apiKey?: string } = {},
) {
  return createOpenAiCompatibleProvider(
    { kind: "remote", baseUrl: "https://api.example.test/v1", model: "m-1" },
    {
      transport,
      lookup: extra.lookup ?? PUBLIC_LOOKUP,
      apiKey: extra.apiKey ?? "test-key",
    },
  );
}

describe("provider configuration", () => {
  it("derives providerId and endpointIdentity", () => {
    const provider = remoteProvider(okTransport([]));
    expect(provider.id).toBe("openai-compatible:remote");
    expect(providerIdFor("local")).toBe("openai-compatible:local");
    expect(provider.endpointIdentity).toBe("https://api.example.test/v1");
    expect(provider.model).toBe("m-1");
  });
  it("remote without API key fails as config", () => {
    expect(() =>
      createOpenAiCompatibleProvider(
        { kind: "remote", baseUrl: "https://api.example.test", model: "m" },
        { transport: okTransport([]), lookup: PUBLIC_LOOKUP },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("missing model and bad bounds fail as config", () => {
    expect(() =>
      createOpenAiCompatibleProvider(
        // @ts-expect-error missing model at runtime
        { kind: "local", baseUrl: "http://127.0.0.1:1" },
        { transport: okTransport([]) },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    expect(() =>
      createOpenAiCompatibleProvider(
        {
          kind: "local",
          baseUrl: "http://127.0.0.1:1",
          model: "m",
          timeoutMs: 120_001,
        },
        { transport: okTransport([]) },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("rejects CRLF/whitespace-bearing API keys at factory time (M1)", () => {
    for (const bad of ["k\r\nX-Injected: 1", "   ", "a b", "key\u0001x"]) {
      expect(
        () =>
          createOpenAiCompatibleProvider(
            { kind: "remote", baseUrl: "https://api.example.test", model: "m" },
            { apiKey: bad, transport: okTransport([]), lookup: PUBLIC_LOOKUP },
          ),
        JSON.stringify(bad),
      ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    }
  });
  it("empty-string key means absent; non-string key fails typed (P5-2)", () => {
    // Remote + "" => behaves as missing key.
    expect(() =>
      createOpenAiCompatibleProvider(
        { kind: "remote", baseUrl: "https://api.example.test", model: "m" },
        { apiKey: "", transport: okTransport([]), lookup: PUBLIC_LOOKUP },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
    // Non-string (JS caller) => typed config error, never raw TypeError.
    expect(() =>
      createOpenAiCompatibleProvider(
        { kind: "local", baseUrl: "http://127.0.0.1:1", model: "m" },
        {
          apiKey: 42 as unknown as string,
          transport: okTransport([]),
        },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }));
  });
  it("http remote base URL fails as endpoint rejection at factory time", () => {
    expect(() =>
      createOpenAiCompatibleProvider(
        { kind: "remote", baseUrl: "http://api.example.test", model: "m" },
        { apiKey: "k", transport: okTransport([]), lookup: PUBLIC_LOOKUP },
      ),
    ).toThrowError(expect.objectContaining({ code: "E_AI_ENDPOINT_REJECTED" }));
  });
});

describe("provider request construction", () => {
  it("posts chat-completions shape with pinned address and servername", async () => {
    const captured: AiTransportRequest[] = [];
    const provider = remoteProvider(okTransport(captured));
    const response = await provider.explain(REQUEST);
    expect(response).toEqual({
      content: "{\"summary\":\"ok\"}",
      finishReason: "stop",
    });
    expect(captured).toHaveLength(1);
    const sent = captured[0];
    if (sent === undefined) throw new Error("no request captured");
    expect(sent.url.href).toBe("https://api.example.test/v1/chat/completions");
    expect(sent.pinned).toEqual({ address: "93.184.216.34", family: 4 });
    expect(sent.servername).toBe("api.example.test");
    expect(sent.headers["authorization"]).toBe("Bearer test-key");
    const body = JSON.parse(sent.body) as Record<string, unknown>;
    expect(body["model"]).toBe("m-1");
    expect(body["temperature"]).toBe(0);
    expect(body["stream"]).toBe(false);
    expect(body["tools"]).toBeUndefined();
    expect(body["messages"]).toEqual(REQUEST.messages);
  });
  it("local provider without key sends no authorization header", async () => {
    const captured: AiTransportRequest[] = [];
    const provider = createOpenAiCompatibleProvider(
      { kind: "local", baseUrl: "http://127.0.0.1:9999", model: "local-1" },
      { transport: okTransport(captured) },
    );
    await provider.explain(REQUEST);
    const sent = captured[0];
    if (sent === undefined) throw new Error("no request captured");
    expect(sent.headers["authorization"]).toBeUndefined();
    expect(sent.url.href).toBe("http://127.0.0.1:9999/chat/completions");
  });
  it("pre-aborted signal fails before any transport call", async () => {
    const captured: AiTransportRequest[] = [];
    const provider = remoteProvider(okTransport(captured));
    const controller = new AbortController();
    controller.abort();
    await expect(provider.explain(REQUEST, controller.signal)).rejects.toMatchObject(
      { code: "E_AI_ABORTED" },
    );
    expect(captured).toHaveLength(0);
  });
  it("null request/message entries fail typed, never raw TypeError (M3)", async () => {
    const provider = remoteProvider(okTransport([]));
    await expect(
      provider.explain(null as unknown as ExplanationRequest),
    ).rejects.toMatchObject({ code: "E_AI_PAYLOAD_INVALID" });
    await expect(
      provider.explain({
        messages: [null],
      } as unknown as ExplanationRequest),
    ).rejects.toMatchObject({ code: "E_AI_PAYLOAD_INVALID" });
  });
  it("strips extra message fields before serialization (M3)", async () => {
    const captured: AiTransportRequest[] = [];
    const provider = remoteProvider(okTransport(captured));
    await provider.explain({
      messages: [
        {
          role: "user",
          content: "hi",
          tool_calls: [{ evil: 1 }],
          name: "n",
        },
      ],
    } as unknown as ExplanationRequest);
    const sent = captured[0];
    if (sent === undefined) throw new Error("no request captured");
    const body = JSON.parse(sent.body) as {
      messages: Record<string, unknown>[];
    };
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });
  it("hung DNS lookup is bounded by timeout and abort (L4)", async () => {
    const hanging = () => new Promise<never>(() => undefined);
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "remote",
        baseUrl: "https://api.example.test",
        model: "m",
        timeoutMs: 1000,
      },
      { apiKey: "k", transport: okTransport([]), lookup: hanging },
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_TIMEOUT",
    });
    const controller = new AbortController();
    const pending = provider.explain(REQUEST, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: "E_AI_ABORTED" });
  });
  it("invalid messages fail payload-invalid; oversized fails payload-limit", async () => {
    const provider = remoteProvider(okTransport([]));
    await expect(
      provider.explain({ messages: [] }),
    ).rejects.toMatchObject({ code: "E_AI_PAYLOAD_INVALID" });
    await expect(
      provider.explain({
        messages: [{ role: "user", content: "x".repeat(1024 * 1024) }],
      }),
    ).rejects.toMatchObject({ code: "E_AI_PAYLOAD_LIMIT" });
  });
  it("DNS resolving to a private address rejects before transport", async () => {
    const captured: AiTransportRequest[] = [];
    const provider = remoteProvider(okTransport(captured), {
      lookup: async () => [{ address: "10.0.0.9", family: 4 }],
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_ENDPOINT_REJECTED",
    });
    expect(captured).toHaveLength(0);
  });
});

describe("provider status and envelope mapping (ADR-032 R-G)", () => {
  function transportWith(
    status: number,
    body: string,
    headers: Record<string, string> = { "content-type": "application/json" },
  ): AiTransport {
    return async () => ({
      status,
      headers,
      body: Buffer.from(body, "utf8"),
    });
  }

  it.each([
    [401, "E_AI_PROVIDER_CONFIG"],
    [403, "E_AI_PROVIDER_CONFIG"],
    [400, "E_AI_PROVIDER_CONFIG"],
    [404, "E_AI_PROVIDER_UNSUPPORTED"],
    [429, "E_AI_NETWORK"],
    [503, "E_AI_NETWORK"],
    [302, "E_AI_ENDPOINT_REJECTED"],
    [418, "E_AI_RESPONSE_INVALID"],
  ])("maps HTTP %s to %s", async (status, code) => {
    const provider = remoteProvider(transportWith(status, "{}"));
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({ code });
  });

  it("never echoes provider bodies or keys in errors", async () => {
    const secret = "sk-live-LEAKME";
    const provider = createOpenAiCompatibleProvider(
      { kind: "remote", baseUrl: "https://api.example.test", model: "m" },
      {
        apiKey: secret,
        lookup: PUBLIC_LOOKUP,
        transport: transportWith(401, `{"error":"bad key ${secret} for user"}`),
      },
    );
    const error = await provider.explain(REQUEST).catch((c: unknown) => c);
    expect(isChangeImpactError(error)).toBe(true);
    if (isChangeImpactError(error)) {
      const serialized = JSON.stringify({
        message: error.message,
        details: error.details,
      });
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("bad key");
    }
  });

  it.each([
    ["not json", "E_AI_RESPONSE_INVALID"],
    ['{"id":"x"}', "E_AI_PROVIDER_UNSUPPORTED"],
    ['{"choices":[]}', "E_AI_RESPONSE_INVALID"],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi","tool_calls":[]},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi","refusal":"no"},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"user","content":"hi"},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":""},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi"},"finish_reason":"length"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi"},"finish_reason":"tool_calls"}]}',
      "E_AI_PROVIDER_UNSUPPORTED",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi"}}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi","function_call":{"name":"f"}},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"},{"message":{"role":"assistant","content":"x","tool_calls":[]},"finish_reason":"tool_calls"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
    [
      '{"choices":[{"message":{"role":"assistant","content":"   "},"finish_reason":"stop"}]}',
      "E_AI_RESPONSE_INVALID",
    ],
  ])("rejects malformed envelope %s", async (body, code) => {
    const provider = remoteProvider(transportWith(200, body));
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({ code });
  });

  it("rejects non-JSON content type on 200", async () => {
    const provider = remoteProvider(
      transportWith(200, "hello", { "content-type": "text/plain" }),
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_RESPONSE_INVALID",
    });
  });

  it("maps generic transport failures to E_AI_NETWORK without leaking", async () => {
    const provider = remoteProvider(async () => {
      throw new Error("socket exploded with Bearer sk-LEAKME");
    });
    const error = await provider.explain(REQUEST).catch((c: unknown) => c);
    expect(isChangeImpactError(error)).toBe(true);
    if (isChangeImpactError(error)) {
      expect(error.code).toBe("E_AI_NETWORK");
      expect(error.message).not.toContain("LEAKME");
    }
  });
  it("passes through typed transport errors unchanged", async () => {
    const { ChangeImpactError } = await import("@changeimpact/core");
    const provider = remoteProvider(async () => {
      throw new ChangeImpactError("E_AI_TIMEOUT", "timed out");
    });
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_TIMEOUT",
    });
  });
  it("rejects oversized injected bodies", async () => {
    const provider = createOpenAiCompatibleProvider(
      {
        kind: "remote",
        baseUrl: "https://api.example.test",
        model: "m",
        maxResponseBytes: 1024,
      },
      {
        apiKey: "k",
        lookup: PUBLIC_LOOKUP,
        transport: transportWith(200, "x".repeat(4096)),
      },
    );
    await expect(provider.explain(REQUEST)).rejects.toMatchObject({
      code: "E_AI_RESPONSE_TOO_LARGE",
    });
  });
});
