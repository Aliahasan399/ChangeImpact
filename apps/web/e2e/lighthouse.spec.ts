import { chromium, expect, test } from "@playwright/test";
import { launch } from "chrome-launcher";
import lighthouse from "lighthouse";
import { WEB_BASE } from "./seed.js";

/**
 * Lighthouse accessibility gate (≥95) on the public login page.
 * Authenticated pages are covered by the axe serious/critical gate in
 * flow.spec.ts. Runs its own headless Chrome via Playwright's binary.
 */
test("login page accessibility scores at least 95", async () => {
  test.setTimeout(300_000);
  const chrome = await launch({
    chromePath: chromium.executablePath(),
    chromeFlags: ["--headless=new", "--no-sandbox", "--disable-gpu"],
  });
  try {
    const result = await lighthouse(`${WEB_BASE}/login`, {
      port: chrome.port,
      onlyCategories: ["accessibility"],
      logLevel: "error",
      formFactor: "desktop",
      screenEmulation: { disabled: true },
    });
    expect(result).not.toBeNull();
    const score = result?.lhr.categories["accessibility"]?.score ?? 0;
    expect(score).toBeGreaterThanOrEqual(0.95);
  } finally {
    await chrome.kill();
  }
});
