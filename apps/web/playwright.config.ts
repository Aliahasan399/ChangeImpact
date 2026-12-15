import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { API_BASE, E2E_DATA_DIR, WEB_BASE } from "./e2e/seed.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

/**
 * E2E gate (P6-7): real Fastify API (built dist) + production Next server
 * over a seeded store/fixture repo. CI builds before running.
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL: WEB_BASE,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `node ${JSON.stringify(path.join(repoRoot, "apps/api/dist/index.js"))}`,
      url: `${API_BASE}/ready`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        CHANGEIMPACT_SERVER_DATA_DIR: E2E_DATA_DIR,
        CHANGEIMPACT_SERVER_PORT: "3100",
        CHANGEIMPACT_SERVER_HOST: "127.0.0.1",
        // Pin AI off regardless of the invoking shell's env (determinism).
        CHANGEIMPACT_AI_ENABLED: "",
      },
    },
    {
      command: `node ${JSON.stringify(path.join(here, "node_modules/next/dist/bin/next"))} start -H 127.0.0.1 -p 3000`,
      url: `${WEB_BASE}/login`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        CHANGEIMPACT_API_URL: API_BASE,
      },
    },
  ],
});
