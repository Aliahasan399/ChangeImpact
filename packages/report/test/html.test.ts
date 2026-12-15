import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseImpactReport, renderImpactHtml } from "../src/index.js";

function goldenReport() {
  const raw = readFileSync(
    new URL(
      "../../../fixtures/fixture-e/expected-impact-report.json",
      import.meta.url,
    ),
    "utf8",
  )
    .replaceAll("ANALYSIS_ID", "a".repeat(64))
    .replaceAll("REPOSITORY_ID", "b".repeat(64))
    .replaceAll("ARTIFACT_DIGEST", "c".repeat(64))
    .replaceAll("GIT_VERSION", "2.55.0");
  return parseImpactReport(JSON.parse(raw) as unknown);
}

describe("renderImpactHtml", () => {
  it("renders findings deterministically with risk cells", () => {
    const report = goldenReport();
    const html = renderImpactHtml(report);
    expect(html).toContain("<title>ChangeImpact analysis</title>");
    expect(html).toContain("Findings 17");
    expect(html).toContain("<table>");
    expect(html).toBe(renderImpactHtml(report));
  });

  it("escapes repository-controlled markup in every interpolated field", () => {
    const report = structuredClone(goldenReport());
    const gap = report.gaps[0];
    if (gap === undefined) throw new Error("expected gap");
    gap.detail = '<script>alert("xss")</script>';
    const finding = report.findings[0];
    if (finding !== undefined) finding.targetPath = "<img src=x onerror=alert(1)>";
    const html = renderImpactHtml(report);
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;script&gt;");
  });
});
