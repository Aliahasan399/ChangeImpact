import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { API_BASE, readSeed } from "./seed.js";

async function login(page: Page, token: string): Promise<void> {
  await page.goto("/login");
  await page.getByLabel(/API token/i).fill(token);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(/\/runs$/);
}

async function expectNoSeriousAxe(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const blocking = results.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  expect(blocking).toEqual([]);
}

test.describe("unauthorized access", () => {
  test("redirects unauthenticated web visits to login", async ({ page }) => {
    await page.goto("/runs");
    await expect(page).toHaveURL(/\/login$/);
  });

  test("rejects unauthenticated API calls and accepts scoped tokens", async ({
    request,
  }) => {
    const seed = await readSeed();
    const noAuth = await request.get(`${API_BASE}/v1/analyses`);
    expect(noAuth.status()).toBe(401);
    const withReader = await request.get(`${API_BASE}/v1/analyses`, {
      headers: { authorization: `Bearer ${seed.readerToken}` },
    });
    expect(withReader.status()).toBe(200);
  });

  test("shows an error for a rejected login token", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel(/API token/i).fill("ci_00000000-0000-0000-0000-000000000000.bogus");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByRole("alert")).toBeVisible();
  });
});

test.describe("dashboard flow over seeded run", () => {
  test("login → runs → summary → findings → detail → graph", async ({ page }) => {
    const seed = await readSeed();
    await login(page, seed.adminToken);

    await expect(page.getByText("completed", { exact: true }).first()).toBeVisible();
    await page.getByRole("link", { name: "Open" }).first().click();
    await expect(page).toHaveURL(new RegExp(`/runs/${seed.seededRunId}$`));
    await expect(
      page.getByRole("heading", { name: "Run summary" }),
    ).toBeVisible();
    // Wait for the loaded report dashboard (not the skeleton) before axe.
    await expect(page.getByText("Findings by risk band")).toBeVisible();
    await expectNoSeriousAxe(page);

    await page.getByRole("link", { name: "Findings" }).click();
    await expect(page).toHaveURL(/\/findings$/);
    await expect(page.getByText(/matching/i)).toBeVisible();

    // Filter by risk band via the GET form; the matching count must drop
    // (the seeded golden run contains non-critical findings too).
    const totalText =
      (await page.getByText(/matching/i).textContent()) ?? "";
    const totalBefore = Number(/(\d+)\s+matching/i.exec(totalText)?.[1] ?? NaN);
    await page.getByLabel(/Risk band/i).selectOption("critical");
    await page.getByRole("button", { name: /apply filters/i }).click();
    await expect(page).toHaveURL(/band=critical/);
    await expect
      .poll(async () => {
        const text = (await page.getByText(/matching/i).textContent()) ?? "";
        return Number(/(\d+)\s+matching/i.exec(text)?.[1] ?? NaN);
      })
      .toBeLessThan(totalBefore);
    await expectNoSeriousAxe(page);

    // Clear filters back to the full list, then open the first detail.
    await page.goto(`/runs/${seed.seededRunId}/findings`);
    await page.getByRole("link", { name: "Detail" }).first().click();
    await expect(page.getByText("Evidence path")).toBeVisible();
    await expect(page.getByText("Risk assessment")).toBeVisible();
    await expectNoSeriousAxe(page);

    // AI is disabled in the e2e server env: explanation explains that.
    await page.getByRole("button", { name: /explain with ai/i }).click();
    await expect(page.getByText(/Server AI features are disabled/i)).toBeVisible();

    await page.getByRole("link", { name: "View in graph" }).click();
    await expect(page.getByText(/Showing \d+ nodes/i)).toBeVisible();
    await expect(
      page.getByRole("region", { name: /Graph nodes and edges/i }),
    ).toBeVisible();
    await expectNoSeriousAxe(page);
  });

  test("settings shows connection and consent state", async ({ page }) => {
    const seed = await readSeed();
    await login(page, seed.adminToken);
    await page.goto("/settings");
    await expect(page.getByText("Connected")).toBeVisible();
    await expect(page.getByText(/Provider configured \(server\)/i)).toBeVisible();
    await expect(page.getByText("No valid consent")).toBeVisible();
    await expectNoSeriousAxe(page);
  });
});

test.describe("start analysis over the fixture repository", () => {
  test("creates a run that completes", async ({ page }) => {
    const seed = await readSeed();
    await login(page, seed.adminToken);
    await page.getByLabel(/Base ref/i).fill(seed.baseRef);
    await page.getByLabel(/Head ref/i).fill(seed.headRef);
    await page.getByRole("button", { name: /start analysis/i }).click();
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/i);
    await expect(
      page.getByRole("heading", { name: "Run summary" }),
    ).toBeVisible();
    // The live-progress region renders while the run is in flight.
    await expect
      .poll(
        async () =>
          (await page.locator('[role="status"]').first().textContent().catch(() => null)) ??
          "",
        { timeout: 30_000 },
      )
      .toMatch(/Running|Queued|stage/i);
    // Live progress (SSE) + bounded post-terminal refresh eventually
    // renders the exact lowercase status badge (not "Completed" label).
    await expect(page.getByText("completed", { exact: true })).toBeVisible({
      timeout: 120_000,
    });
    await page.getByRole("link", { name: "Findings" }).click();
    await expect(page.getByText(/matching/i)).toBeVisible();
  });
});
