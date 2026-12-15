// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "../src/components/login-form.js";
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
