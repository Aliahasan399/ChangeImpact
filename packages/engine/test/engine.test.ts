import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "@changeimpact/engine";
import { fixturePath } from "../../../test/helpers/repo.js";

const goldenPath = path.resolve(
  process.cwd(),
  "test/golden/basic-summary.json",
);

describe("engine.runScan (moved from CLI)", () => {
  it("preserves Phase 1 output byte-for-byte", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const golden = await readFile(goldenPath, "utf8");

    expect(result.report.schemaVersion).toBe("1.0");
    expect(result.report.tool.phase).toBe("repository-intelligence");
    expect(`${result.json}\n`).toBe(golden);
  });

  it("returns the manifest and artifacts to callers", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    expect(result.manifest.files.length).toBeGreaterThan(0);
    expect(result.artifacts.symbols.length).toBeGreaterThan(0);
  });
});
