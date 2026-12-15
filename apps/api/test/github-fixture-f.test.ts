import { generateKeyPairSync, createHmac } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileServerStore } from "@changeimpact/server-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadApiConfig } from "../src/config.js";

/**
 * Fixture Repo F corpus (ADR-034): recorded webhook payloads +
 * independently derived expected outcomes (fixtures/fixture-f/).
 * Acceptance layer only — processing scenarios live in
 * github-pr-analysis.test.ts. The dispatcher is never started here.
 */
const SECRET = "whsec-test-secret";
const FIXTURE_ROOT = path.resolve(
  process.cwd(),
  "fixtures/fixture-f",
);

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;

interface ExpectedCase {
  id: string;
  file: string;
  event: string;
  deliveryId: string | null;
  signature: "valid" | "invalid" | "missing";
  repeat?: number;
  expect: {
    http: number;
    accepted?: boolean;
    ignored?: boolean;
    deduplicated?: boolean;
    state?: string;
  };
}

let dir: string;
let store: FileServerStore;

async function makeApp() {
  const config = loadApiConfig({
    CHANGEIMPACT_SERVER_DATA_DIR: dir,
    CHANGEIMPACT_GITHUB_WEBHOOK_SECRET: SECRET,
    CHANGEIMPACT_GITHUB_APP_ID: "99",
    CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY: PRIVATE_KEY_PEM.replace(/\n/gu, "\\n"),
  });
  const app = buildApp({ store, config, audit: () => undefined });
  await app.ready();
  return app;
}

function sign(body: Buffer, mode: "valid" | "invalid" | "missing"): string | null {
  if (mode === "missing") return null;
  const mac = createHmac("sha256", mode === "valid" ? SECRET : "wrong-secret")
    .update(body)
    .digest("hex");
  return `sha256=${mac}`;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-fx-f-"));
  store = new FileServerStore(dir);
  await store.init();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("Fixture Repo F webhook corpus", () => {
  it("matches every expected outcome in expected-outcomes.json", { timeout: 180_000 }, async () => {
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(FIXTURE_ROOT, "expected-outcomes.json"),
        "utf8",
      ),
    ) as { cases: ExpectedCase[] };
    const app = await makeApp();
    try {
      for (const testCase of manifest.cases) {
        const body = await fs.readFile(path.join(FIXTURE_ROOT, testCase.file));
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-github-event": testCase.event,
        };
        const signature = sign(body, testCase.signature);
        if (signature !== null) headers["x-hub-signature-256"] = signature;
        if (testCase.deliveryId !== null) {
          headers["x-github-delivery"] = testCase.deliveryId;
        }
        const repeats = testCase.repeat ?? 1;
        let lastStatus = 0;
        let lastBody: Record<string, unknown> = {};
        for (let i = 0; i < repeats; i += 1) {
          const res = await app.inject({
            method: "POST",
            url: "/v1/github/webhook",
            headers,
            payload: body,
          });
          lastStatus = res.statusCode;
          lastBody = res.json() as Record<string, unknown>;
        }
        expect(lastStatus, testCase.id).toBe(testCase.expect.http);
        if (testCase.expect.ignored === true) {
          expect(lastBody["ignored"], testCase.id).toBe(true);
        }
        if (testCase.expect.deduplicated === true) {
          expect(lastBody["deduplicated"], testCase.id).toBe(true);
        }
        if (testCase.expect.accepted === true) {
          expect(lastBody["accepted"], testCase.id).toBe(true);
          const record = await store.getGitHubDelivery(
            testCase.deliveryId as string,
          );
          expect(record?.state, testCase.id).toBe(testCase.expect.state);
        } else if (
          testCase.deliveryId !== null &&
          testCase.expect.http >= 400
        ) {
          expect(
            await store.getGitHubDelivery(testCase.deliveryId),
            testCase.id,
          ).toBeNull();
        }
      }
      // Exactly the accepted cases produced durable records.
      const accepted = manifest.cases.filter(
        (c) => c.expect.accepted === true,
      ).length;
      expect(await store.listGitHubDeliveries()).toHaveLength(accepted);
    } finally {
      await app.close();
    }
  });
});
