import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evidenceId } from "@changeimpact/core";
import { buildEvidenceForEdges, runChangeAnalysis } from "@changeimpact/engine";
import {
  buildImpactReport,
  parseImpactReport,
  stringifyImpactReport,
  type ImpactReport,
} from "@changeimpact/report";
import {
  createFixtureDRepo,
  removeFixtureDRepo,
  type FixtureDRepo,
} from "../../../test/helpers/fixture-d.js";
import { fixturePath } from "../../../test/helpers/repo.js";

/**
 * Fixture Repo D golden (Phase 3 acceptance): barrels, aliases, cycles,
 * dynamic import, public package entry, test file. Expected direct and
 * transitive sets are asserted exactly; the dynamic-import finding is
 * probable, never confirmed. Golden normalization mirrors Fixture C
 * (analysisId/gitVersion/repositoryId only; commit OIDs reproducible via
 * pinned author/committer dates).
 */

let repo: FixtureDRepo | undefined;
afterEach(() => {
  if (repo !== undefined) {
    removeFixtureDRepo(repo.dir);
    repo = undefined;
  }
});

async function analyze(fixture?: FixtureDRepo): Promise<ImpactReport> {
  repo = fixture ?? createFixtureDRepo();
  const result = await runChangeAnalysis({
    root: repo.dir,
    base: repo.base,
    head: repo.head,
    comparison: "direct",
  });
  const referenced = new Set<string>();
  for (const a of result.riskAssessments) {
    for (const f of a.factors) for (const id of f.evidenceIds) referenced.add(id);
  }
  return buildImpactReport({
    analysisId: result.analysisId,
    baseSnapshot: result.baseSnapshot,
    headSnapshot: result.headSnapshot,
    effectiveBaseOid: result.effectiveBaseOid,
    headOid: result.headOid,
    gitVersion: result.gitVersion,
    comparison: result.comparison,
    effectiveLimits: result.effectiveLimits,
    changeSet: result.changeSet,
    symbolChanges: result.symbolChanges,
    symbolMappingGaps: result.symbolMappingGaps,
    impact: result.impact,
    testIntelligence: result.testIntelligence,
    riskAssessments: result.riskAssessments,
    coverage: result.coverage,
    additionalEvidence: buildEvidenceForEdges(
      result.headArtifacts.edges.filter((e) => referenced.has(evidenceId(e.id))),
      result.headArtifacts,
    ),
  });
}

function normalize(report: ImpactReport): unknown {
  const clone = JSON.parse(stringifyImpactReport(report)) as ImpactReport;
  clone.scan.analysisId = "ANALYSIS_ID";
  clone.scan.gitVersion = "GIT_VERSION";
  clone.scan.repositoryId = "REPOSITORY_ID";
  return clone;
}

describe("Fixture Repo D (golden impact report)", () => {
  it("matches the golden report and the exact expected finding sets", { timeout: 120_000 }, async () => {
    const report = await analyze();
    expect(parseImpactReport(report)).toEqual(report);

    const byKey = new Map(
      report.findings.map((f) => [`${f.targetType}:${f.targetPath}`, f]),
    );
    expect(byKey.get("file:src/lib/barrel.ts")).toMatchObject({ classification: "direct", depth: 1 });
    expect(byKey.get("file:src/feature.ts")).toMatchObject({ classification: "direct" });
    expect(byKey.get("symbol:src/feature.ts")).toMatchObject({ classification: "direct" });
    expect(byKey.get("file:src/lib/cycle-a.ts")).toMatchObject({ classification: "direct" });
    expect(byKey.get("file:src/lib/cycle-b.ts")).toMatchObject({ classification: "transitive", depth: 2 });
    expect(byKey.get("symbol:src/lib/cycle-b.ts")).toMatchObject({ classification: "transitive", depth: 2 });
    expect(byKey.get("file:src/index.ts")).toMatchObject({ classification: "public-surface", depth: 1 });
    expect(byKey.get("file:src/app.ts")).toMatchObject({ classification: "transitive", depth: 2 });
    expect(byKey.get("file:src/lib/util.test.ts")).toMatchObject({ classification: "test-only" });
    expect(byKey.get("symbol:src/lib/util.test.ts")).toMatchObject({ classification: "test-only" });
    // Dynamic import: probable, never confirmed (Phase 3 acceptance).
    expect(byKey.get("file:src/dynamic.ts")).toMatchObject({
      classification: "direct",
      certainty: "probable",
    });
    // Unrelated and seed files are not findings.
    expect(report.findings.some((f) => f.targetPath === "src/unrelated.ts")).toBe(false);
    expect(report.findings.some((f) => f.targetPath === "src/lib/util.ts")).toBe(false);
    expect(report.findings.some((f) => f.targetPath === "src/lazy.ts")).toBe(false);
    // Cycle terminates: every target reported once.
    const keys = report.findings.map((f) => `${f.targetType}:${f.targetId}:${f.classification}`);
    expect(new Set(keys).size).toBe(keys.length);

    const golden = JSON.parse(
      readFileSync(
        path.join(fixturePath("fixture-d"), "expected-impact-report.json"),
        "utf8",
      ),
    ) as unknown;
    expect(normalize(report)).toEqual(golden);
  });

  it("keeps every report path inside the repository (security)", { timeout: 120_000 }, async () => {
    const report = await analyze();
    const serialized = stringifyImpactReport(report);
    expect(serialized).not.toContain(repo!.dir);
    expect(serialized).not.toContain(repo!.dir.replaceAll("\\", "/"));
    for (const finding of report.findings) {
      expect(finding.targetPath.startsWith("/")).toBe(false);
      expect(finding.targetPath.split("/")).not.toContain("..");
      expect(finding.evidencePath.length).toBe(finding.depth);
    }
    for (const item of report.evidence) {
      expect(item.filePath.startsWith("/")).toBe(false);
      expect(item.filePath.split("/")).not.toContain("..");
    }
  });

  it("is byte-deterministic across runs", { timeout: 120_000 }, async () => {
    repo = createFixtureDRepo();
    const first = await analyze(repo);
    const second = await analyze(repo);
    expect(stringifyImpactReport(second)).toBe(stringifyImpactReport(first));
  });
});
