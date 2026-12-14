import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ImpactReport } from "@changeimpact/report";
import { parseImpactReport } from "@changeimpact/report";
import { describe, expect, it } from "vitest";
import {
  buildFindingPayload,
  redactSecrets,
} from "../src/index.js";

const ANALYSIS_ID = "a".repeat(64);
const REPO_ID = "f".repeat(64);
const FINDING_ID = "1".repeat(64);
const OTHER_FINDING_ID = "2".repeat(64);

function hex(char: string): string {
  return char.repeat(64);
}

function makeReport(overrides: Record<string, unknown> = {}): ImpactReport {
  const report = {
    schemaVersion: "1.1",
    tool: { name: "changeimpact", version: "0.1.0", phase: "impact-analysis" },
    scan: {
      analysisId: ANALYSIS_ID,
      baseSnapshotId: hex("3"),
      headSnapshotId: hex("4"),
      repositoryId: REPO_ID,
      gitVersion: "2.55.0",
      comparison: "direct",
      fileChangeCount: 1,
      symbolChangeCount: 1,
      findingCount: 2,
      evidenceCount: 3,
      gapCount: 1,
      seedCount: 1,
      visitedNodes: 2,
      partial: false,
      effectiveLimits: {
        maxFileBytes: 2097152,
        maxBlobBytes: 2097152,
        maxGaps: 500,
        maxSymbolMatchesPerHunk: 16,
        maxRenameCandidates: 64,
      },
      recommendationCount: 2,
      testGapCount: 0,
      riskAssessmentCount: 1,
      riskModelVersion: "risk-model/0.1",
      riskModelMode: "full",
      coverageStatus: "valid",
    },
    findings: [
      {
        id: FINDING_ID,
        targetType: "symbol",
        targetId: "symbol:src/service.ts#service@35:function",
        targetPath: "src/service.ts",
        classification: "direct",
        depth: 1,
        certainty: "confirmed",
        confidence: 0.95,
        seedId: "symbol:src/util.ts#utilfn@10:function",
        evidencePath: ["edge-1"],
        evidenceRefs: ["ev-1"],
      },
      {
        id: OTHER_FINDING_ID,
        targetType: "file",
        targetId: "file:src/other.ts",
        targetPath: "src/other.ts",
        classification: "direct",
        depth: 1,
        certainty: "confirmed",
        confidence: 0.9,
        seedId: "symbol:src/util.ts#utilfn@10:function",
        evidencePath: ["edge-2"],
        evidenceRefs: ["ev-other"],
      },
    ],
    evidence: [
      {
        id: "ev-1",
        kind: "symbol-reference",
        filePath: "src/service.ts",
        edgeId: "edge-1",
        certainty: "confirmed",
        confidence: 0.95,
        spanStart: 10,
        spanEnd: 20,
        specifier: "./util",
      },
      {
        id: "ev-fanin",
        kind: "import-specifier",
        filePath: "src/main.ts",
        edgeId: "edge-9",
        certainty: "confirmed",
        confidence: 0.95,
      },
      {
        id: "ev-other",
        kind: "import-specifier",
        filePath: "src/other.ts",
        edgeId: "edge-2",
        certainty: "confirmed",
        confidence: 0.9,
      },
    ],
    gaps: [
      {
        code: "traversal-truncated",
        detail: "depth limit reached",
        count: 1,
        filePath: "src/service.ts",
      },
    ],
    testInventory: [],
    recommendations: [
      {
        id: hex("5"),
        findingId: FINDING_ID,
        targetType: "symbol",
        targetId: "symbol:src/service.ts#service@35:function",
        targetPath: "src/service.ts",
        testFileId: "file:tests/service.test.ts",
        testPath: "tests/service.test.ts",
        tier: 1,
        certainty: "confirmed",
        confidence: 0.95,
        basis: "symbol-reference",
        graphDistance: 1,
      },
      {
        id: hex("6"),
        findingId: OTHER_FINDING_ID,
        targetType: "file",
        targetId: "file:src/other.ts",
        targetPath: "src/other.ts",
        testFileId: "file:tests/other.test.ts",
        testPath: "tests/other.test.ts",
        tier: 2,
        certainty: "inferred",
        confidence: 0.7,
        basis: "path-convention",
        graphDistance: 1,
      },
    ],
    testGaps: [],
    coverage: {
      status: "valid",
      format: "istanbul",
      files: [
        { path: "src/service.ts", format: "istanbul", stale: false, fraction: 0.5 },
      ],
      symbols: [
        {
          symbolId: "symbol:src/service.ts#service@35:function",
          path: "src/service.ts",
          fraction: 0.5,
          state: "partially-mapped",
          provenance: "runtime-observed",
        },
      ],
    },
    riskAssessments: [
      {
        id: hex("7"),
        findingId: FINDING_ID,
        score: 36,
        band: "medium",
        modelVersion: "risk-model/0.1",
        mode: "full",
        factors: [
          {
            id: "changeSeverity",
            rawValue: 0.6,
            normalized: 0.6,
            weight: 0.28,
            contribution: 0.168,
            // Change IDs, not evidence rows (ADR-032 R-B): not citeable.
            evidenceIds: ["change-xyz"],
          },
          {
            id: "fanIn",
            rawValue: 1,
            normalized: 0.0858,
            weight: 0.22,
            contribution: 0.0189,
            evidenceIds: ["ev-fanin"],
          },
        ],
      },
    ],
    ...overrides,
  };
  return report as unknown as ImpactReport;
}

describe("buildFindingPayload — single-finding allowlist", () => {
  it("includes only the selected finding, its evidence union, and its facts", () => {
    const built = buildFindingPayload(makeReport(), FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    expect(built.payload.finding.id).toBe(FINDING_ID);
    expect(built.payload.evidence.map((row) => row.id)).toEqual([
      "ev-1",
      "ev-fanin",
    ]);
    expect(built.serialized).not.toContain("src/other.ts");
    expect(built.serialized).not.toContain(OTHER_FINDING_ID);
    expect(built.payload.recommendations).toHaveLength(1);
    expect(built.payload.recommendations[0]?.testPath).toBe(
      "tests/service.test.ts",
    );
    expect(built.payload.riskAssessment?.score).toBe(36);
    expect(built.payload.coverage?.observation.kind).toBe("symbol");
    // repositoryId never leaves the process (R-H).
    expect(built.serialized).not.toContain(REPO_ID);
    expect(built.serialized).not.toContain("repositoryId");
    expect(built.preview.sha256).toBe(
      createHash("sha256").update(built.serialized, "utf8").digest("hex"),
    );
    expect(built.byteSize).toBe(Buffer.byteLength(built.serialized, "utf8"));
  });

  it("is deterministic across builds", () => {
    const first = buildFindingPayload(makeReport(), FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    const second = buildFindingPayload(makeReport(), FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    expect(second.serialized).toBe(first.serialized);
    expect(second.preview.sha256).toBe(first.preview.sha256);
  });

  it("rejects unknown findings and missing evidence rows", () => {
    expect(() =>
      buildFindingPayload(makeReport(), hex("9"), { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_USAGE" }));
    const broken = makeReport();
    const finding = broken.findings[0];
    if (finding === undefined) throw new Error("expected finding");
    finding.evidenceRefs = ["ev-missing"];
    expect(() =>
      buildFindingPayload(broken, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(
      expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }),
    );
  });

  it("rejects absolute paths and secret-bearing basenames", () => {
    const absolute = makeReport();
    const finding = absolute.findings[0];
    if (finding === undefined) throw new Error("expected finding");
    finding.targetPath = "/etc/service.ts";
    expect(() =>
      buildFindingPayload(absolute, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(
      expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }),
    );

    const secretEvidence = makeReport();
    const row = secretEvidence.evidence[0];
    if (row === undefined) throw new Error("expected evidence");
    row.filePath = "config/.env.local";
    expect(() =>
      buildFindingPayload(secretEvidence, FINDING_ID, {
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }),
    );
  });
});

describe("payload redaction and truncation", () => {
  it("redacts secrets in gap detail but never structured IDs", () => {
    const report = makeReport();
    const gap = report.gaps[0];
    if (gap === undefined) throw new Error("expected gap");
    gap.detail =
      "password=hunter2 authorization: Bearer abcdefghij1234567890 done";
    const built = buildFindingPayload(report, FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    expect(built.payload.gaps[0]?.detail).not.toContain("hunter2");
    expect(built.payload.gaps[0]?.detail).not.toContain("abcdefghij1234567890");
    expect(built.payload.gaps[0]?.detail).toContain("[REDACTED]");
    expect(built.preview.redactedCount).toBeGreaterThan(0);
    expect(built.payload.finding.id).toBe(FINDING_ID);
  });

  it("truncates optional sections deterministically under a small budget", () => {
    const report = makeReport();
    for (let index = 0; index < 9; index += 1) {
      const copy = structuredClone(report.recommendations[0]);
      if (copy === undefined) throw new Error("expected recommendation");
      copy.id = hex(String(index + 2));
      copy.testPath = `tests/${"long".repeat(20)}-${index}.test.ts`;
      report.recommendations.push(copy);
      report.scan.recommendationCount += 1;
    }
    const built = buildFindingPayload(report, FINDING_ID, {
      maxPayloadBytes: 2048,
    });
    expect(built.byteSize).toBeLessThanOrEqual(2048);
    expect(built.payload.finding.id).toBe(FINDING_ID);
    expect(built.payload.evidence.length).toBeGreaterThan(0);
    expect(built.preview.omitted).toContain("recommendations");
  });

  it("fails with payload-limit when essential content alone exceeds budget", () => {
    const report = makeReport();
    const finding = report.findings[0];
    if (finding === undefined) throw new Error("expected finding");
    const rows = [];
    for (let index = 0; index < 40; index += 1) {
      rows.push({
        id: `ev-bulk-${index}`,
        kind: "symbol-reference",
        filePath: `src/deeply/nested/path/module-${index}.ts`,
        edgeId: `edge-bulk-${index}`,
        certainty: "confirmed",
        confidence: 0.95,
      });
    }
    report.evidence = [...report.evidence, ...rows];
    report.scan.evidenceCount = report.evidence.length;
    finding.evidenceRefs = rows.map((row) => row.id);
    expect(() =>
      buildFindingPayload(report, FINDING_ID, { maxPayloadBytes: 1024 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_LIMIT" }));
  });

  it("rejects out-of-range budgets as config errors", () => {
    expect(() =>
      buildFindingPayload(makeReport(), FINDING_ID, { maxPayloadBytes: 512 }),
    ).toThrowError(
      expect.objectContaining({ code: "E_AI_PROVIDER_CONFIG" }),
    );
  });
});

describe("path policy hardening (review F1–F3, F8)", () => {
  it("control check is stateless across calls (F1 regression)", () => {
    const primed = makeReport();
    const primedFinding = primed.findings[0];
    if (primedFinding === undefined) throw new Error("expected finding");
    primedFinding.targetPath = "src/service.ts\u0001";
    expect(() =>
      buildFindingPayload(primed, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
    const next = makeReport();
    const nextFinding = next.findings[0];
    if (nextFinding === undefined) throw new Error("expected finding");
    nextFinding.targetPath = "\u0001x.ts";
    expect(() =>
      buildFindingPayload(next, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
  });

  it("rejects unsafe coverage and recommendation paths (F2)", () => {
    const badCoverage = makeReport();
    const symbol = badCoverage.coverage.symbols[0];
    if (symbol === undefined) throw new Error("expected coverage symbol");
    symbol.path = "/home/alice/.env";
    expect(() =>
      buildFindingPayload(badCoverage, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));

    const badTest = makeReport();
    const recommendation = badTest.recommendations[0];
    if (recommendation === undefined) throw new Error("expected recommendation");
    recommendation.testPath = "/home/alice/.env";
    expect(() =>
      buildFindingPayload(badTest, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
  });

  it("rejects backslash traversal and secret forms (F3/F12)", () => {
    for (const badPath of ["..\\x.ts", "src\\..\\x.ts", "~user/x.ts"]) {
      const report = makeReport();
      const finding = report.findings[0];
      if (finding === undefined) throw new Error("expected finding");
      finding.targetPath = badPath;
      expect(
        () =>
          buildFindingPayload(report, FINDING_ID, { maxPayloadBytes: 16384 }),
        badPath,
      ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
    }
    const secretEvidence = makeReport();
    const row = secretEvidence.evidence[0];
    if (row === undefined) throw new Error("expected evidence");
    row.filePath = "config\\.env";
    expect(() =>
      buildFindingPayload(secretEvidence, FINDING_ID, {
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));

    const upper = makeReport();
    const upperRow = upper.evidence[0];
    if (upperRow === undefined) throw new Error("expected evidence");
    upperRow.filePath = "config/.ENV";
    expect(() =>
      buildFindingPayload(upper, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
  });

  it("rejects absolute paths and credential URLs in free text (final MEDIUM-1)", () => {
    const bySpecifier = makeReport();
    const specRow = bySpecifier.evidence[0];
    if (specRow === undefined) throw new Error("expected evidence");
    specRow.specifier = "/srv/gitlab/secret-client/key";
    expect(() =>
      buildFindingPayload(bySpecifier, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));

    const byDetail = makeReport();
    const gap = byDetail.gaps[0];
    if (gap === undefined) throw new Error("expected gap");
    gap.detail = "see /home/alice/.env for details";
    expect(() =>
      buildFindingPayload(byDetail, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));

    const byUrl = makeReport();
    const urlGap = byUrl.gaps[0];
    if (urlGap === undefined) throw new Error("expected gap");
    urlGap.detail = "fetch https://user:hunter2@internal.example/x";
    expect(() =>
      buildFindingPayload(byUrl, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));

    // Delimiter/encoding variants from the final-review LOW residual.
    for (const detail of [
      "path=/srv/gitlab/key",
      "see //srv/gitlab/key",
      "at file:///srv/key",
      "unc \\\\server\\share\\key",
    ]) {
      const variant = makeReport();
      const variantGap = variant.gaps[0];
      if (variantGap === undefined) throw new Error("expected gap");
      variantGap.detail = detail;
      expect(
        () =>
          buildFindingPayload(variant, FINDING_ID, {
            maxPayloadBytes: 16384,
          }),
        detail,
      ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
    }

    // Benign prose with a credential-free loopback URL still builds.
    const benign = makeReport();
    const benignGap = benign.gaps[0];
    if (benignGap === undefined) throw new Error("expected gap");
    benignGap.detail = "local server at http://127.0.0.1:11434/v1 responded";
    expect(() =>
      buildFindingPayload(benign, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).not.toThrow();
  });

  it("fails on control characters in gap detail (F8)", () => {
    const report = makeReport();
    const gap = report.gaps[0];
    if (gap === undefined) throw new Error("expected gap");
    gap.detail = "bad\u0001detail";
    expect(() =>
      buildFindingPayload(report, FINDING_ID, { maxPayloadBytes: 16384 }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
  });

  it("malformed report shapes fail typed, never TypeError (F9)", () => {
    expect(() =>
      buildFindingPayload(undefined as unknown as ImpactReport, FINDING_ID, {
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
    const noGaps = makeReport() as unknown as Record<string, unknown>;
    delete noGaps["gaps"];
    expect(() =>
      buildFindingPayload(noGaps as unknown as ImpactReport, FINDING_ID, {
        maxPayloadBytes: 16384,
      }),
    ).toThrowError(expect.objectContaining({ code: "E_AI_PAYLOAD_INVALID" }));
  });

  it("deduplicates repeated evidence rows (F13)", () => {
    const report = makeReport();
    const row = report.evidence[0];
    if (row === undefined) throw new Error("expected evidence");
    report.evidence = [row, ...report.evidence];
    report.scan.evidenceCount = report.evidence.length;
    const built = buildFindingPayload(report, FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    const ids = built.payload.evidence.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("file-target findings select the file coverage observation", () => {
    const report = makeReport();
    const finding = report.findings[0];
    if (finding === undefined) throw new Error("expected finding");
    finding.targetType = "file";
    finding.targetId = "file:src/service.ts";
    const built = buildFindingPayload(report, FINDING_ID, {
      maxPayloadBytes: 16384,
    });
    expect(built.payload.coverage?.observation.kind).toBe("file");
  });

  it("evidence-optionals stage strips specifiers/spans last (stage coverage)", () => {
    const report = makeReport();
    const row = report.evidence[0];
    if (row === undefined) throw new Error("expected evidence");
    row.specifier = "a".repeat(900);
    const built = buildFindingPayload(report, FINDING_ID, {
      maxPayloadBytes: 2048,
    });
    expect(built.preview.omitted).toContain("evidence-optionals");
    const first = built.payload.evidence[0];
    expect(first?.specifier).toBeUndefined();
    expect(first?.spanStart).toBeUndefined();
    expect(built.payload.evidence.length).toBeGreaterThan(0);
  });
});

describe("redactSecrets", () => {
  it("redacts PEM blocks", () => {
    const input =
      "before -----BEGIN PRIVATE KEY-----\nMIIBsecret\n-----END PRIVATE KEY----- after";
    const result = redactSecrets(input);
    expect(result.text).toBe("before [REDACTED] after");
    expect(result.redactions).toBe(1);
  });
  it("redacts assignments and bearer tokens", () => {
    expect(redactSecrets("api_key=abc123xyz").text).toContain("[REDACTED]");
    expect(redactSecrets("Bearer abcdefghij9876543210").text).toBe(
      "Bearer [REDACTED]",
    );
    expect(redactSecrets("token: 'supersecret'").text).not.toContain(
      "supersecret",
    );
  });
  it("redacts high-entropy tokens but keeps low-entropy identifiers", () => {
    const hot = "X9fQ2mZ8pL4wR7tY3nB6sK1vD5hJ0aE";
    expect(redactSecrets(`leaked ${hot} end`).text).not.toContain(hot);
    const calm = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(redactSecrets(`id ${calm} end`).text).toContain(calm);
  });
  it("does not orphan bearer credentials after assignments (F4)", () => {
    const result = redactSecrets("password=Bearer abcdefghij1234567890");
    expect(result.text).not.toContain("abcdefghij1234567890");
  });
  it("redacts Basic authorization and JSON-quoted assignments (F5)", () => {
    expect(
      redactSecrets("Authorization: Basic dXNlcjpwYXNz").text,
    ).not.toContain("dXNlcjpwYXNz");
    expect(redactSecrets('{"password": "hunter2"}').text).not.toContain(
      "hunter2",
    );
  });
  it("redacts prefixed names and == separators (F6)", () => {
    expect(
      redactSecrets("mytoken=supersecretvalue123").text,
    ).not.toContain("supersecretvalue123");
    expect(redactSecrets("password == hunter2").text).not.toContain("hunter2");
  });
  it("redacts short bearers and unterminated PEM blocks (F7)", () => {
    expect(redactSecrets("Bearer abc123").text).toBe("Bearer [REDACTED]");
    const unterminated = redactSecrets(
      "start -----BEGIN PRIVATE KEY-----\nabc123shortbody",
    );
    expect(unterminated.text).not.toContain("abc123shortbody");
  });
  it("leaves ordinary text untouched", () => {
    const result = redactSecrets("depth limit reached at src/service.ts");
    expect(result.text).toBe("depth limit reached at src/service.ts");
    expect(result.redactions).toBe(0);
  });
});

describe("Fixture E golden integration", () => {
  it("builds a valid payload from the real golden report", () => {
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
    const report = parseImpactReport(JSON.parse(raw) as unknown);
    const assessed = report.schemaVersion === "1.1" ? report : undefined;
    const assessment = assessed?.riskAssessments[0];
    if (assessment === undefined) throw new Error("expected assessment");
    const built = buildFindingPayload(report, assessment.findingId, {
      maxPayloadBytes: 16384,
    });
    expect(built.payload.finding.id).toBe(assessment.findingId);
    expect(built.payload.riskAssessment?.id).toBe(assessment.id);
    expect(built.serialized).not.toContain("b".repeat(64));
    expect(built.serialized).not.toContain("repositoryId");
    expect(built.byteSize).toBeLessThanOrEqual(16384);
    const reportEvidenceIds = new Set(report.evidence.map((row) => row.id));
    for (const row of built.payload.evidence) {
      expect(reportEvidenceIds.has(row.id)).toBe(true);
    }
  });
});
