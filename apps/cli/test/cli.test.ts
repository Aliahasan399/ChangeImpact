import { describe, expect, it } from "vitest";
import { executeScan, runScan } from "@changeimpact/cli";
import { formatSummary } from "../src/format.js";
import { fixturePath } from "../../../test/helpers/repo.js";

describe("CLI formatting and usage", () => {
  it("renders a useful human summary", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const text = formatSummary(result.report, "report.json");

    expect(text).toContain("Files: 4 (1 test)");
    expect(text).toContain("Symbols:");
    expect(text).toContain("Edges:");
    expect(text).toContain("Languages: ts=4");
    expect(text).toContain("Output: report.json");
  });

  it("renders top gaps when present", async () => {
    const result = await runScan({ root: fixturePath("basic") });
    const text = formatSummary({
      ...result.report,
      gaps: [
        ...result.report.gaps,
        {
          code: "unsupported-file",
          detail: "Unsupported file extension .md.",
          count: 2,
          filePath: "README.md",
        },
      ],
    });

    expect(text).toContain("Top gaps:");
    expect(text).toContain("unsupported-file (2) README.md");
  });

  it("rejects an unsupported format before scanning", async () => {
    await expect(
      executeScan(fixturePath("basic"), { format: "yaml" }),
    ).rejects.toMatchObject({ code: "E_USAGE" });
  });
});
