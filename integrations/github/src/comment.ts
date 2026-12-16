import type {
  ChangeReport,
  ImpactReportV11,
} from "@changeimpact/report";

/**
 * PR comment rendering + annotation mapping (ADR-034 R-M).
 * Repository-controlled strings are untrusted: everything interpolated
 * is single-lined and escaped so filenames cannot break fences,
 * inject headings/HTML, or impersonate ChangeImpact sections.
 */

/** Render-time revalidation: never emit a link we cannot prove safe. */
function isSafeDashboardLink(baseUrl: string, runId: string): boolean {
  if (!/^[0-9a-f-]{36}$/iu.test(runId)) return false;
  try {
    const url = new URL(baseUrl);
    return (
      url.protocol === "https:" &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.origin === baseUrl.replace(/\/+$/u, "")
    );
  } catch {
    return false;
  }
}

export const MAX_COMMENT_CHARS = 65_000;
export const MAX_ANNOTATIONS_PER_REQUEST = 50;

export function prCommentMarker(
  githubRepositoryId: number,
  pullNumber: number,
): string {
  return `<!-- changeimpact:pr:${githubRepositoryId}:${pullNumber} -->`;
}

export function escapeCommentText(value: string): string {
  const singleLine = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const escaped = singleLine
    .replace(/\\/gu, "\\\\")
    .replace(/`/gu, "'")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/\|/gu, "\\|")
    .replace(/\[/gu, "\\[")
    .replace(/\]/gu, "\\]")
    .replace(/\(/gu, "\\(")
    .replace(/\)/gu, "\\)");
  return escaped.startsWith("#") ? `\\${escaped}` : escaped;
}

export interface RenderPrCommentInput {
  impact: ImpactReportV11;
  change: ChangeReport;
  conclusion: "success" | "failure" | "neutral";
  reason: string | null;
  failOn: string;
  githubRepositoryId: number;
  pullNumber: number;
  maxFindings: number;
  publicBaseUrl?: string | undefined;
  runId?: string | undefined;
  unannotatedCount?: number | undefined;
}

function bandCounts(report: ImpactReportV11): Map<string, number> {
  const counts = new Map<string, number>();
  for (const assessment of report.riskAssessments) {
    counts.set(assessment.band, (counts.get(assessment.band) ?? 0) + 1);
  }
  return counts;
}

export function renderPrComment(input: RenderPrCommentInput): string {
  const { impact, change } = input;
  const marker = prCommentMarker(input.githubRepositoryId, input.pullNumber);
  const assessments = new Map(
    impact.riskAssessments.map((a) => [a.findingId, a] as const),
  );
  const firstRecommendation = new Map<string, string>();
  for (const rec of impact.recommendations) {
    if (!firstRecommendation.has(rec.findingId)) {
      firstRecommendation.set(rec.findingId, rec.testPath);
    }
  }
  const symbolChangeCount =
    (change as { symbolChanges?: unknown[] }).symbolChanges?.length ?? 0;

  let maxFindings = Math.max(0, Math.min(input.maxFindings, 50));
  for (;;) {
    const lines: string[] = [
      marker,
      `## ChangeImpact analysis — ${input.conclusion}`,
      "",
      `Base \`${impact.scan.baseOid?.slice(0, 12) ?? "(none)"}\` → Head \`${impact.scan.headOid?.slice(0, 12) ?? "(none)"}\` (${impact.scan.comparison})`,
      `Changed files: ${change.files.length} · Symbol changes: ${symbolChangeCount} · Findings: ${impact.findings.length} · Evidence: ${impact.evidence.length}`,
    ];
    const bands = [...bandCounts(impact).entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([band, count]) => `${band}=${count}`)
      .join(" ");
    lines.push(`Risk assessments: ${impact.riskAssessments.length}${bands.length > 0 ? ` (${bands})` : ""} · Model ${escapeCommentText(impact.scan.riskModelVersion)}`);
    lines.push(
      `Coverage: ${impact.coverage.status} · Recommended tests: ${impact.recommendations.length} · Test gaps: ${impact.testGaps.length}`,
    );
    if (impact.scan.partial) {
      lines.push("⚠️ Partial analysis: some results were truncated or unavailable (see gaps).");
    }
    lines.push("", "**Top findings**");
    const shown = impact.findings.slice(0, maxFindings);
    if (shown.length === 0) {
      lines.push("- No findings in the bounded top list.");
    }
    for (const finding of shown) {
      const assessment = assessments.get(finding.id);
      const risk =
        assessment !== undefined
          ? `risk ${assessment.band} (${assessment.score})`
          : "risk unassessed";
      lines.push(
        `- \`${escapeCommentText(finding.targetPath)}\` (${escapeCommentText(finding.classification)}, depth ${finding.depth}, ${escapeCommentText(finding.certainty)} ${Math.round(finding.confidence * 100)}%) — ${risk}`,
      );
      const testPath = firstRecommendation.get(finding.id);
      if (testPath !== undefined) {
        lines.push(`  Test: \`${escapeCommentText(testPath)}\``);
      }
    }
    if (impact.findings.length > shown.length) {
      lines.push(`- … and ${impact.findings.length - shown.length} more findings not shown.`);
    }
    if (impact.testGaps.length > 0 && maxFindings > 0) {
      lines.push("", "**Test gaps**");
      for (const gap of impact.testGaps.slice(0, 5)) {
        lines.push(
          `- ${escapeCommentText(gap.coverageState)}: ${escapeCommentText(gap.reason)} (\`${escapeCommentText(gap.targetPath)}\`)`,
        );
      }
      if (impact.testGaps.length > 5) {
        lines.push(`- … and ${impact.testGaps.length - 5} more test gaps.`);
      }
    }
    if (impact.gaps.length > 0) {
      lines.push("", "**Analysis gaps**");
      const byKey = new Map<string, number>();
      for (const gap of impact.gaps) {
        byKey.set(gap.code, (byKey.get(gap.code) ?? 0) + gap.count);
      }
      const top = [...byKey.entries()]
        .sort(([ac, an], [bc, bn]) => bn - an || (ac < bc ? -1 : ac > bc ? 1 : 0))
        .slice(0, 5);
      for (const [code, count] of top) {
        lines.push(`- ${escapeCommentText(code)} ×${count}`);
      }
    }
    if ((input.unannotatedCount ?? 0) > 0) {
      lines.push(
        `Annotations: ${input.unannotatedCount} finding(s) have no proven diff-line location and are listed above only.`,
      );
    }
    lines.push(
      "",
      `Gate: **${input.conclusion}** (--fail-on ${escapeCommentText(input.failOn)}${input.reason !== null ? `, ${escapeCommentText(input.reason)}` : ""})`,
    );
    if (
      input.publicBaseUrl !== undefined &&
      input.runId !== undefined &&
      isSafeDashboardLink(input.publicBaseUrl, input.runId)
    ) {
      lines.push(
        `Report: [ChangeImpact dashboard](${input.publicBaseUrl}/runs/${encodeURIComponent(input.runId)})`,
      );
    }
    const body = lines.join("\n");
    if (body.length <= MAX_COMMENT_CHARS || maxFindings === 0) {
      return body.length <= MAX_COMMENT_CHARS
        ? body
        : `${marker}\n## ChangeImpact analysis — ${input.conclusion}\n\nComment truncated to fit GitHub limits; see the Check Run summary.`;
    }
    maxFindings = Math.max(0, Math.floor(maxFindings / 2));
  }
}

export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "failure" | "warning" | "notice";
  title: string;
  message: string;
}

/** A decoded path GitHub will accept verbatim as an annotation target. */
function isSafeAnnotationPath(decoded: string): boolean {
  return (
    decoded.length > 0 &&
    !decoded.startsWith("/") &&
    !decoded.includes("\\") &&
    !/[\p{Cc}\p{Cf}]/u.test(decoded) &&
    !decoded.split("/").some((s) => s === "" || s === "." || s === "..")
  );
}

export interface AnnotationMapping {
  annotations: CheckAnnotation[];
  unannotatedCount: number;
}

/**
 * Evidence-backed annotations only: a finding annotates when its first
 * evidence row has a span inside a changed-file diff hunk (new side).
 * Everything else stays in the comment summary — never fabricated.
 */
export function buildAnnotations(
  impact: ImpactReportV11,
  change: ChangeReport,
): AnnotationMapping {
  // Key ranges by the DECODED path GitHub expects; evidence rows carry
  // the display (escaped) form, mapped here. Paths whose decoded form
  // is not a safe relative POSIX path are never annotated.
  const rangesByPath = new Map<string, Array<{ start: number; end: number }>>();
  const decodedByDisplay = new Map<string, string>();
  for (const file of change.files) {
    const display = file.newPath?.display;
    const rawBase64 = file.newPath?.rawBase64;
    if (display === undefined || rawBase64 === undefined) continue;
    const bytes = Buffer.from(rawBase64, "base64");
    const decoded = bytes.toString("utf8");
    // Only exact UTF-8 round-trips are annotatable API paths.
    if (!Buffer.from(decoded, "utf8").equals(bytes)) continue;
    if (!isSafeAnnotationPath(decoded)) continue;
    decodedByDisplay.set(display, decoded);
    const ranges: Array<{ start: number; end: number }> = [];
    for (const hunk of file.hunks) {
      if (hunk.newLines > 0) {
        ranges.push({
          start: hunk.newStart,
          end: hunk.newStart + hunk.newLines - 1,
        });
      }
    }
    if (ranges.length > 0) rangesByPath.set(decoded, ranges);
  }
  const evidenceById = new Map(impact.evidence.map((row) => [row.id, row] as const));
  const assessments = new Map(
    impact.riskAssessments.map((a) => [a.findingId, a] as const),
  );
  const firstRecommendation = new Map<string, string>();
  for (const rec of impact.recommendations) {
    if (!firstRecommendation.has(rec.findingId)) {
      firstRecommendation.set(rec.findingId, rec.basis);
    }
  }
  const sorted = [...impact.findings].sort((a, b) => {
    const scoreA = assessments.get(a.id)?.score ?? -1;
    const scoreB = assessments.get(b.id)?.score ?? -1;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const annotations: CheckAnnotation[] = [];
  for (const finding of sorted) {
    const firstEvidenceId = finding.evidenceRefs[0];
    const evidence =
      firstEvidenceId !== undefined ? evidenceById.get(firstEvidenceId) : undefined;
    const spanStart = evidence?.spanStart;
    const decodedPath =
      evidence !== undefined
        ? decodedByDisplay.get(evidence.filePath)
        : undefined;
    const ranges =
      decodedPath !== undefined ? rangesByPath.get(decodedPath) : undefined;
    if (
      evidence === undefined ||
      spanStart === undefined ||
      spanStart < 1 ||
      ranges === undefined
    ) {
      continue;
    }
    const range = ranges.find(
      (r) => r.start >= 1 && spanStart >= r.start && spanStart <= r.end,
    );
    if (range === undefined) continue;
    const endLine = Math.min(evidence.spanEnd ?? spanStart, range.end);
    const assessment = assessments.get(finding.id);
    const band = assessment?.band ?? "low";
    const level =
      band === "critical" || band === "high"
        ? ("failure" as const)
        : band === "medium"
          ? ("warning" as const)
          : ("notice" as const);
    const basis = firstRecommendation.get(finding.id);
    const message = (
      basis !== undefined
        ? basis
        : `${finding.classification} finding (${finding.certainty}) at depth ${finding.depth}`
    )
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .slice(0, 500);
    annotations.push({
      path: decodedPath as string,
      start_line: spanStart,
      end_line: Math.max(spanStart, endLine),
      annotation_level: level,
      title: `ChangeImpact: ${
        assessment !== undefined
          ? `${band} risk (${assessment.score})`
          : "unassessed risk"
      }`.slice(0, 100),
      message,
    });
  }
  return { annotations, unannotatedCount: impact.findings.length - annotations.length };
}

export function annotationBatches(
  annotations: readonly CheckAnnotation[],
): CheckAnnotation[][] {
  const batches: CheckAnnotation[][] = [];
  for (let i = 0; i < annotations.length; i += MAX_ANNOTATIONS_PER_REQUEST) {
    batches.push(annotations.slice(i, i + MAX_ANNOTATIONS_PER_REQUEST));
  }
  return batches;
}
