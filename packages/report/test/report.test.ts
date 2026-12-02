import { describe, expect, it } from "vitest";
import { analyzeManifest } from "@changeimpact/analyzer-ts";
import { scanRepository } from "@changeimpact/repo-intel";
import {
  GraphSummarySchema,
  buildGraphSummary,
  stableStringify,
  stringifyGraphSummary,
} from "@changeimpact/report";
import { fixturePath } from "../../../test/helpers/repo.js";

describe("graph-summary report", () => {
  it("validates and serializes deterministically", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const artifacts = await analyzeManifest(manifest);
    const first = buildGraphSummary(manifest, artifacts);
    const second = buildGraphSummary(
      manifest,
      {
        ...artifacts,
        files: [...artifacts.files].reverse(),
        symbols: [...artifacts.symbols].reverse(),
        edges: [...artifacts.edges].reverse(),
      },
    );

    expect(GraphSummarySchema.parse(first)).toEqual(first);
    expect(stringifyGraphSummary(first)).toBe(stringifyGraphSummary(second));
    expect(first.schemaVersion).toBe("1.0");
    expect(first.tool.phase).toBe("repository-intelligence");
    expect(first.scan.fileCount).toBe(4);
    expect(first.scan.testFiles).toBe(1);
  });

  it("does not leak absolute host paths or source content", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const artifacts = await analyzeManifest(manifest);
    const json = stringifyGraphSummary(buildGraphSummary(manifest, artifacts));

    expect(json).not.toContain(fixturePath("basic"));
    expect(json).not.toContain("TOKEN=");
    expect(json).not.toContain("export const VERSION");
  });

  it("rejects future-stage fields at every level", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const artifacts = await analyzeManifest(manifest);
    const report = buildGraphSummary(manifest, artifacts);

    expect(() =>
      GraphSummarySchema.parse({ ...report, risk: { score: 10 } }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({ ...report, impact: [] }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({ ...report, diff: {} }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({ ...report, testRecommendation: [] }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({
        ...report,
        scan: { ...report.scan, riskScore: 1 },
      }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({
        ...report,
        files: [{ ...report.files[0], impact: "direct" }],
      }),
    ).toThrow();
    expect(() =>
      GraphSummarySchema.parse({
        ...report,
        edges: [{ ...report.edges[0], testRecommendation: "run" }],
      }),
    ).toThrow();
  });

  it("sanitizes absolute paths in diagnostic details", async () => {
    const manifest = await scanRepository(fixturePath("basic"));
    const artifacts = await analyzeManifest(manifest);
    const withGap = buildGraphSummary(manifest, {
      ...artifacts,
      gaps: [
        ...artifacts.gaps,
        {
          code: "scan-error",
          detail: "could not read C:\\secret\\file.ts and /home/user/secret.ts",
          count: 1,
        },
      ],
    });
    const json = stringifyGraphSummary(withGap);
    expect(json).not.toContain("C:\\secret\\file.ts");
    expect(json).not.toContain("/home/user/secret.ts");
    expect(json).toContain("<absolute-path>");
  });

  it("stableStringify sorts object keys but preserves array order", () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(
      '{\n  "a": 2,\n  "b": 1\n}',
    );
    expect(stableStringify({ values: [2, 1] })).toBe(
      '{\n  "values": [\n    2,\n    1\n  ]\n}',
    );
  });
});
