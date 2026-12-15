// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiConsentPanel } from "../src/components/ai-consent-panel.js";
import { ExplainWithAi } from "../src/components/explain-with-ai.js";
import { GraphTextAlternative } from "../src/components/graph-text-alternative.js";
import { LiveRunProgress } from "../src/components/live-run-progress.js";
import { LoginForm } from "../src/components/login-form.js";
import { RiskBadge } from "../src/components/risk-badge.js";
import { StartAnalysisForm } from "../src/components/start-analysis-form.js";
import { StatusBadge } from "../src/components/status-badge.js";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockClear();
  refresh.mockClear();
});

class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];
  readyState = 1;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(event: Event) => void>>();
  closed = false;

  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }

  addEventListener(name: string, handler: (event: Event) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(handler);
    this.listeners.set(name, list);
  }

  removeEventListener(name: string, handler: (event: Event) => void): void {
    const list = this.listeners.get(name) ?? [];
    this.listeners.set(name, list.filter((h) => h !== handler));
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emit(name: string, data: unknown): void {
    const event = new MessageEvent("message", { data: JSON.stringify(data) });
    for (const handler of this.listeners.get(name) ?? []) handler(event);
  }
}

const CONSENT_STATUS = {
  repositoryId: "b".repeat(64),
  configured: true,
  present: false,
  valid: false,
  revoked: false,
  policyVersion: null,
};

describe("StatusBadge", () => {
  it("renders the run status accessibly", () => {
    render(<StatusBadge status="completed" />);
    expect(screen.getByText("completed")).toBeTruthy();
  });
});

describe("RiskBadge", () => {
  it("renders band and score as text (not color-only)", () => {
    render(<RiskBadge band="critical" score={92} />);
    expect(screen.getByText(/critical · 92/i)).toBeTruthy();
  });

  it("renders an em dash when unassessed", () => {
    render(<RiskBadge band={null} score={null} />);
    expect(screen.getByText("—")).toBeTruthy();
  });
});

describe("GraphTextAlternative", () => {
  it("lists nodes/edges and links finding nodes to detail", () => {
    render(
      <GraphTextAlternative
        runId="run-1"
        graph={{
          kind: "finding-evidence-projection",
          runId: "run-1",
          rootId: "finding:f1",
          requestedRootId: "f1",
          depth: 2,
          truncated: false,
          omittedNodes: 0,
          omittedEdges: 0,
          nodes: [
            {
              id: "finding:f1",
              kind: "finding",
              label: "src/a.ts",
              data: { findingId: "f1" },
            },
            { id: "evidence:e1", kind: "evidence", label: "src/a.ts" },
          ],
          edges: [
            {
              id: "e",
              from: "finding:f1",
              to: "evidence:e1",
              kind: "evidence-ref",
              certainty: "confirmed",
            },
          ],
        }}
      />,
    );
    const link = screen.getByRole("link", { name: /open finding/i });
    expect(link.getAttribute("href")).toBe("/runs/run-1/findings/f1");
    expect(screen.getByText(/finding:f1 —evidence-ref→ evidence:e1/i)).toBeTruthy();
  });
});

describe("LiveRunProgress", () => {
  it("shows stage progress and refreshes on done", async () => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    render(<LiveRunProgress runId="run-1" initialStatus="running" />);
    const source = MockEventSource.instances[0]!;
    expect(source.url).toBe("/api/analyses/run-1/events");
    source.emit("stage", {
      seq: 1,
      runId: "run-1",
      type: "stage",
      stage: "scanning",
      stageIndex: 1,
      stageCount: 9,
    });
    await waitFor(() =>
      expect(screen.getByText(/scanning \(stage 2 of 9\)/i)).toBeTruthy(),
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("22");
    source.emit("done", { seq: 2, runId: "run-1", type: "done" });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(source.closed).toBe(true);
  });

  it("refreshes on a terminal error event (failed run)", async () => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    render(<LiveRunProgress runId="run-2" initialStatus="running" />);
    const source = MockEventSource.instances[0]!;
    source.emit("error", {
      seq: 3,
      runId: "run-2",
      type: "error",
      code: "E_ANALYSIS",
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(source.closed).toBe(true);
  });

  it("ignores data-less connection errors (native reconnect owns them)", async () => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    render(<LiveRunProgress runId="run-3" initialStatus="running" />);
    const source = MockEventSource.instances[0]!;
    refresh.mockClear();
    source.emit("error", undefined);
    // Give effects a tick; nothing should close or refresh.
    await waitFor(() => expect(source.closed).toBe(false));
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("AiConsentPanel", () => {
  it("requires acknowledgement, then grants via the proxy with CSRF header", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ...CONSENT_STATUS,
        valid: true,
        present: true,
        policyVersion: "ai-policy/1.0",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AiConsentPanel status={CONSENT_STATUS} />);
    const grantButton = screen.getByRole("button", { name: /grant consent/i });
    expect((grantButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      screen.getByLabelText(/I understand that finding evidence/i),
    );
    fireEvent.click(grantButton);
    await waitFor(() =>
      expect(screen.getByText(/Consent valid for this repository/i)).toBeTruthy(),
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe("/api/ai/consent");
    expect(init.headers["x-changeimpact-request"]).toBe("1");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body["retentionAcknowledged"]).toBe(true);
    expect(body["repositoryId"]).toBe("b".repeat(64));
  });
});

describe("ExplainWithAi", () => {
  it("renders a returned artifact labelled as AI-generated", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          schemaVersion: "ai-explanation/1.0",
          report: { analysisId: "a".repeat(64), reportSchemaVersion: "1.1" },
          findingId: "f1",
          status: "ai-generated",
          provider: "p",
          model: "m",
          promptVersion: "explain-finding@1.0.0",
          summary: "S.",
          mechanism: "M.",
          riskRationale: "R.",
          caveats: ["C."],
          claims: [{ text: "T.", evidenceIds: ["e1"] }],
          citations: [{ evidenceId: "e1", purpose: "claim" }],
        }),
      })),
    );
    render(<ExplainWithAi runId="run-1" findingId="f1" />);
    fireEvent.click(screen.getByRole("button", { name: /explain with ai/i }));
    await waitFor(() => expect(screen.getByText("S.")).toBeTruthy());
    expect(screen.getByRole("status").textContent).toContain("AI-generated");
    expect(screen.getByText(/\[e1\]/i)).toBeTruthy();
  });

  it("maps ai_disabled errors without a Settings link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        json: async () => ({ code: "ai_disabled" }),
      })),
    );
    render(<ExplainWithAi runId="run-1" findingId="f1" />);
    fireEvent.click(screen.getByRole("button", { name: /explain with ai/i }));
    await waitFor(() =>
      expect(screen.getByText(/Server AI features are disabled/i)).toBeTruthy(),
    );
    expect(screen.queryByRole("link", { name: /settings/i })).toBeNull();
  });

  it("maps consent errors to a Settings link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        json: async () => ({ code: "ai_consent_required" }),
      })),
    );
    render(<ExplainWithAi runId="run-1" findingId="f1" />);
    fireEvent.click(screen.getByRole("button", { name: /explain with ai/i }));
    await waitFor(() =>
      expect(screen.getByRole("link", { name: /settings/i })).toBeTruthy(),
    );
  });
});

describe("StartAnalysisForm", () => {
  it("posts to the proxy with idempotency and CSRF headers", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: "run-1" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <StartAnalysisForm
        repositories={[{ id: "repo-1", displayName: "demo" }]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Base ref"), {
      target: { value: "main" },
    });
    fireEvent.click(screen.getByRole("button", { name: /start analysis/i }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/runs/run-1"));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe("/api/analyses");
    expect(init.method).toBe("POST");
    expect(init.headers["x-changeimpact-request"]).toBe("1");
    expect(init.headers["idempotency-key"]).toMatch(
      /^[0-9a-f-]{36}$/iu,
    );
  });

  it("shows an empty-state message without repositories", () => {
    render(<StartAnalysisForm repositories={[]} />);
    expect(screen.getByText(/No repositories are registered/i)).toBeTruthy();
  });
});

describe("LoginForm", () => {
  it("surfaces API rejection without navigating", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false })),
    );
    render(<LoginForm />);
    fireEvent.change(screen.getByLabelText(/API token/i), {
      target: { value: "ci_bad" },
    });
    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toBeTruthy(),
    );
    expect(push).not.toHaveBeenCalled();
  });
});
