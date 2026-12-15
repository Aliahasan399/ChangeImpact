// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphTextAlternative } from "../src/components/graph-text-alternative.js";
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
  vi.unstubAllGlobals();
  push.mockClear();
  refresh.mockClear();
});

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
