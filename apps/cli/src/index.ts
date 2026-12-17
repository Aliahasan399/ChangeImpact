#!/usr/bin/env node
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import {
  ChangeImpactError,
  isChangeImpactError,
  RISK_BANDS,
  type ScanConfigInput,
} from "@changeimpact/core";
import {
  AI_CONSENT_POLICY_VERSION,
  AI_DATA_CATEGORIES,
  EXPLAIN_PROMPT_VERSION,
  assertFeatureGates,
  buildFallbackExplanation,
  buildFindingPayload,
  checkConsent,
  consentIdentityFor,
  createOpenAiCompatibleProvider,
  explainFindingWithProvider,
  grantConsent,
  ProviderConfigSchema,
  loadConsentStore,
  resolveAiEnvSettings,
  resolveConfigDir,
  resolveProviderSettings,
  revokeConsent,
  serializeExplanation,
  type AiEnvField,
  type AiEnvSettings,
  type AiExplanationArtifact,
  type ConsentIdentity,
  type BuiltPayload,
  type ExplanationProvider,
  type ProviderKind,
} from "@changeimpact/ai";
import {
  buildAnalysisReports,
  runChangeAnalysis,
  runScan,
} from "@changeimpact/engine";
import {
  discoverRepositoryLayout,
  resolveRepositoryIdentity,
} from "@changeimpact/git-intel";
import {
  FileServerStore,
  resolveServerDataDir,
  type ServerStore,
  type TokenAdminStore,
} from "@changeimpact/server-store";
import type {
  FileStoreMigrationManifest,
  RestoreServerBackupResult,
  ServerBackupManifest,
} from "@changeimpact/postgres-store";
import {
  buildChangeReport,
  parseImpactReport,
  renderMarkdownReport,
  stringifyChangeReport,
  stringifyImpactReport,
  type ChangeReport,
  type ImpactReport,
  type ImpactReportV11,
} from "@changeimpact/report";
import { Command, CommanderError } from "commander";
import {
  formatDryRunPreview,
  formatExplanationText,
} from "./explain-format.js";
import {
  formatChangeSummary,
  formatImpactSummary,
  formatSummary,
  projectChangedOnly,
  sanitizeTerminal,
} from "./format.js";
import {
  discoverCliConfig,
  resolveCliConfig,
  type CliFlagValues,
  type ResolvedCliConfig,
} from "./cli-config.js";
import { executeInit } from "./init.js";
import { installNoNetworkGuard, noNetworkError } from "./no-network.js";

export { runScan } from "@changeimpact/engine";
export type { RunScanOptions, RunScanResult } from "@changeimpact/engine";
export {
  runChangeAnalysis,
  type RunChangeAnalysisOptions,
  type RunChangeAnalysisResult,
} from "@changeimpact/engine";

export const CLI_VERSION = "1.0.0";

export interface ScanCommandOptions {
  format?: string;
  out?: string;
  maxFiles?: number;
  maxDirectories?: number;
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
  /** Explicit config file path (ADR-034 R-A). */
  config?: string;
  include?: string[];
  exclude?: string[];
  noNetwork?: boolean;
}

function parsePositiveInteger(value: string): number {
  if (!/^\d+$/u.test(value)) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Expected a positive integer, received: ${value}`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Expected a positive integer, received: ${value}`,
    );
  }
  return parsed;
}

function scanFlagsFrom(
  options: ScanCommandOptions,
): CliFlagValues {
  return {
    include: options.include,
    exclude: options.exclude,
    noNetwork: options.noNetwork,
    maxFiles: options.maxFiles,
    maxDirectories: options.maxDirectories,
    maxEntries: options.maxEntries,
    maxFileBytes: options.maxFileBytes,
    maxTotalBytes: options.maxTotalBytes,
    maxDepth: options.maxDepth,
  };
}

export async function executeScan(
  root: string,
  options: ScanCommandOptions = {},
): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported format "${format}". Use "text" or "json".`,
    );
  }

  const cliConfig = await resolveCliConfig(
    root,
    scanFlagsFrom(options),
    options.config,
  );
  const result = await runScan({
    root,
    ...cliConfig.scanInput,
  });

  const output =
    format === "json"
      ? `${result.json}\n`
      : `${formatSummary(result.report, options.out)}\n`;

  if (options.out !== undefined) {
    await fs.writeFile(path.resolve(options.out), output, "utf8");
    process.stderr.write(`Wrote ${options.out}\n`);
  } else {
    process.stdout.write(output);
  }

  return 0;
}

export interface ChangesCommandOptions {
  base?: string;
  head?: string;
  comparison?: string;
  format?: string;
  out?: string;
  /** Shorthand for `--head WORKING_TREE`. */
  worktree?: boolean;
  includeUntracked?: boolean;
  /** Fails (exit 1) when any assessed finding is at/above this risk band. */
  failOn?: string;
  /** Path to a supplied Istanbul/V8 coverage JSON artifact. */
  coverage?: string;
  /** Explicit config file path (ADR-034 R-A). */
  config?: string;
  include?: string[];
  exclude?: string[];
  /** Output projection only; full analysis always runs (R-B). */
  changedOnly?: boolean;
  noNetwork?: boolean;
  /** Internal: scan config resolved from config file/env/flags. */
  scanConfig?: ScanConfigInput;
}

function revisionFlagsFrom(
  options: ChangesCommandOptions,
): CliFlagValues {
  return {
    failOn: options.failOn,
    comparison: options.comparison,
    includeUntracked: options.includeUntracked,
    include: options.include,
    exclude: options.exclude,
    changedOnly: options.changedOnly,
    noNetwork: options.noNetwork,
  };
}

async function resolveRevisionCliConfig(
  root: string,
  options: ChangesCommandOptions,
): Promise<{ merged: ChangesCommandOptions; cliConfig: ResolvedCliConfig }> {
  const cliConfig = await resolveCliConfig(
    root,
    revisionFlagsFrom(options),
    options.config,
  );
  const merged: ChangesCommandOptions = { ...options, scanConfig: cliConfig.scanInput };
  if (cliConfig.failOn !== undefined) merged.failOn = cliConfig.failOn;
  if (cliConfig.comparison !== undefined) merged.comparison = cliConfig.comparison;
  if (cliConfig.includeUntracked !== undefined) {
    merged.includeUntracked = cliConfig.includeUntracked;
  }
  return { merged, cliConfig };
}

const BAND_RANK = new Map<string, number>(
  RISK_BANDS.map((band, index) => [band, index] as const),
);

const COVERAGE_HARD_MAX_BYTES = 256 * 1024 * 1024;

export interface ChangesExecutionResult {
  readonly report: ChangeReport;
  readonly json: string;
}

interface ResolvedRevisionOptions {
  readonly format: string;
  readonly base: string;
  readonly head: string;
  readonly comparison: "merge-base" | "direct";
}

function resolveRevisionOptions(
  options: ChangesCommandOptions,
  commandName: string,
  allowedFormats: readonly string[] = ["text", "json"],
): ResolvedRevisionOptions {
  const format = options.format ?? "text";
  if (!allowedFormats.includes(format)) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported format "${format}". Use ${allowedFormats.map((f) => `"${f}"`).join(" or ")}.`,
    );
  }
  if (options.base === undefined || options.base.length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      `The --base <ref> option is required for the ${commandName} command.`,
    );
  }
  if (options.worktree === true && options.head !== undefined) {
    throw new ChangeImpactError(
      "E_USAGE",
      "Use either --worktree or --head, not both.",
    );
  }
  const comparison = options.comparison ?? "merge-base";
  if (comparison !== "merge-base" && comparison !== "direct") {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported comparison "${comparison}". Use "merge-base" or "direct".`,
    );
  }
  return {
    format,
    base: options.base,
    head: options.worktree === true ? "WORKING_TREE" : (options.head ?? "HEAD"),
    comparison,
  };
}

async function runRevisionAnalysis(
  root: string,
  options: ChangesCommandOptions,
  resolved: ResolvedRevisionOptions,
  coverageBytes?: Uint8Array,
) {
  return runChangeAnalysis({
    root,
    base: resolved.base,
    head: resolved.head,
    comparison: resolved.comparison,
    ...(options.includeUntracked === true
      ? { gitConfig: { includeUntracked: true } }
      : {}),
    ...(options.scanConfig !== undefined
      ? { scanConfig: options.scanConfig }
      : {}),
    ...(coverageBytes !== undefined ? { coverage: { bytes: coverageBytes } } : {}),
  });
}

async function readCoverageFile(coveragePath: string): Promise<Uint8Array> {
  const resolvedPath = path.resolve(coveragePath);
  // Pre-check before open: opening a FIFO/device can block indefinitely.
  const preStat = await fs.stat(resolvedPath).catch(() => undefined);
  if (preStat === undefined) {
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Coverage file is not accessible: ${coveragePath}`,
    );
  }
  if (!preStat.isFile()) {
    throw new ChangeImpactError("E_USAGE", `Coverage path is not a file: ${coveragePath}`);
  }
  let handle;
  try {
    handle = await fs.open(resolvedPath, "r");
  } catch {
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Coverage file is not accessible: ${coveragePath}`,
    );
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ChangeImpactError("E_USAGE", `Coverage path is not a file: ${coveragePath}`);
    }
    if (stat.size > COVERAGE_HARD_MAX_BYTES) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Coverage artifact size ${stat.size} exceeds the ${COVERAGE_HARD_MAX_BYTES}-byte hard cap.`,
      );
    }
    const bytes = await handle.readFile();
    if (bytes.length > COVERAGE_HARD_MAX_BYTES) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Coverage artifact size ${bytes.length} exceeds the ${COVERAGE_HARD_MAX_BYTES}-byte hard cap.`,
      );
    }
    return bytes;
  } catch (error) {
    if (isChangeImpactError(error)) throw error;
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Coverage file is not accessible: ${coveragePath}`,
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Thin surface (ADR-023): parse options, run engine, build report, format. */
export async function executeChanges(
  root: string,
  options: ChangesCommandOptions = {},
): Promise<ChangesExecutionResult> {
  const { merged } = await resolveRevisionCliConfig(root, options);
  const resolved = resolveRevisionOptions(merged, "changes");
  const result = await runRevisionAnalysis(root, merged, resolved);

  const report = buildChangeReport({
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
  });
  const json = stringifyChangeReport(report);

  const output =
    resolved.format === "json"
      ? `${json}\n`
      : `${formatChangeSummary(report, options.out)}\n`;
  if (options.out !== undefined) {
    await fs.writeFile(path.resolve(options.out), output, "utf8");
    process.stderr.write(`Wrote ${options.out}\n`);
  } else {
    process.stdout.write(output);
  }
  return { report, json };
}

export interface AnalyzeExecutionResult {
  readonly report: ImpactReportV11;
  readonly json: string;
  /** 1 when --fail-on threshold is met (after output is written), else 0. */
  readonly exitCode: number;
}

/** `analyze` surface (M3-3/P4-4): revision resolution, impact report out. */
export async function executeAnalyze(
  root: string,
  options: ChangesCommandOptions = {},
): Promise<AnalyzeExecutionResult> {
  const { merged: mergedOptions, cliConfig } =
    await resolveRevisionCliConfig(root, options);
  const resolved = resolveRevisionOptions(mergedOptions, "analyze", [
    "text",
    "json",
    "md",
  ]);
  let failOnRank: number | undefined;
  if (mergedOptions.failOn !== undefined) {
    failOnRank = BAND_RANK.get(mergedOptions.failOn);
    if (failOnRank === undefined) {
      throw new ChangeImpactError(
        "E_USAGE",
        `Unsupported --fail-on "${mergedOptions.failOn}". Use "low", "medium", "high", or "critical".`,
      );
    }
  }
  const coverageBytes =
    mergedOptions.coverage !== undefined
      ? await readCoverageFile(mergedOptions.coverage)
      : undefined;
  const result = await runRevisionAnalysis(
    root,
    mergedOptions,
    resolved,
    coverageBytes,
  );

  // Shared composition with the API (ADR-033 R-L).
  const { changeReport, impactReport: report } = buildAnalysisReports(result);
  const json = stringifyImpactReport(report);

  // ADR-034 R-B: --changed-only is a text/md output projection over the
  // full analysis (graph facts and JSON output are never reduced).
  const projected =
    cliConfig.changedOnly === true && resolved.format !== "json"
      ? projectChangedOnly(report, changeReport)
      : undefined;

  let output: string;
  if (resolved.format === "json") {
    output = `${json}\n`;
  } else if (resolved.format === "md") {
    output = renderMarkdownReport({
      changeReport,
      impactReport: projected?.report ?? report,
    });
  } else {
    output = `${formatImpactSummary(report, options.out, projected)}\n`;
  }
  if (options.out !== undefined) {
    await fs.writeFile(path.resolve(options.out), output, "utf8");
    process.stderr.write(`Wrote ${options.out}\n`);
  } else {
    process.stdout.write(output);
  }

  // Policy threshold evaluated only after output is written (ADR-031 R10).
  // ADR-034 R-E: with --fail-on set, incomplete analyses (partial scan or
  // unassessed findings) fail closed — absent assessment is never low risk.
  let exitCode = 0;
  if (failOnRank !== undefined) {
    const met = result.riskAssessments.filter(
      (a) => (BAND_RANK.get(a.band) ?? -1) >= failOnRank,
    );
    const assessed = new Set(result.riskAssessments.map((a) => a.findingId));
    const unassessed = report.findings.some((f) => !assessed.has(f.id));
    const incomplete = report.scan.partial === true || unassessed;
    if (incomplete) {
      exitCode = 1;
      process.stderr.write(
        "Incomplete analysis: --fail-on cannot pass on partial or unassessed results.\n",
      );
    }
    if (met.length > 0) {
      exitCode = 1;
      process.stderr.write(
        `Risk threshold met: --fail-on ${mergedOptions.failOn} (${met.length} finding(s) at or above ${mergedOptions.failOn}).\n`,
      );
    }
  }
  return { report, json, exitCode };
}

export interface AiConsentCommandOptions {
  repo?: string;
  providerKind?: string;
  baseUrl?: string;
  model?: string;
  maxPayloadBytes?: number;
  yes?: boolean;
  env?: NodeJS.ProcessEnv;
  confirm?: (preview: string) => Promise<boolean>;
  print?: (text: string) => void;
}

export interface AiRevokeCommandOptions {
  repo?: string;
  /** Escape hatch (HIGH-3/R-L): revoke by identity when discovery fails. */
  repositoryId?: string;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
}

/** Minting-identical repository identity (ADR-032 R-A): discover, then digest. */
async function resolveRepositoryIdForPath(
  repoPath: string,
): Promise<{ root: string; repositoryId: string }> {
  const layout = await discoverRepositoryLayout(path.resolve(repoPath));
  const identity = resolveRepositoryIdentity(layout.root);
  return { root: layout.root, repositoryId: identity.id };
}

/** Canonicalize via the nearest existing ancestor (containment, not identity). */
async function canonicalizePath(target: string): Promise<string> {
  const absolute = path.resolve(target);
  try {
    return await fs.realpath(absolute);
  } catch {
    let current = absolute;
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      try {
        const realParent = await fs.realpath(parent);
        return path.join(realParent, path.relative(parent, absolute));
      } catch {
        current = parent;
      }
    }
  }
}

/** Consent state must never live inside the analyzed (untrusted) repo (R-F). */
async function assertConfigDirOutsideRepo(
  configDir: string,
  root: string,
): Promise<void> {
  const resolved = await canonicalizePath(configDir);
  const canonicalRoot = await canonicalizePath(root);
  const relative = path.relative(canonicalRoot, resolved);
  const inside =
    relative === "" ||
    !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
  if (inside) {
    throw new ChangeImpactError(
      "E_AI_PROVIDER_CONFIG",
      "AI consent storage must not be inside the analyzed repository.",
    );
  }
}

export function formatConsentPreview(input: {
  repositoryId: string;
  providerId: string;
  providerKind: ProviderKind;
  endpointIdentity: string;
  modelId: string;
  maxPayloadBytes: number;
}): string {
  return [
    "ChangeImpact AI consent",
    `Repository identity: ${input.repositoryId}`,
    `Provider: ${input.providerId} (${input.providerKind} endpoint)`,
    `Endpoint: ${input.endpointIdentity}`,
    `Model: ${input.modelId}`,
    `Prompt: ${EXPLAIN_PROMPT_VERSION}`,
    `Consent policy: ${AI_CONSENT_POLICY_VERSION}`,
    `Data categories sent: ${AI_DATA_CATEGORIES.join(", ")}`,
    "Source snippets: never sent in this policy version.",
    "Redaction: secret-bearing free text is redacted before sending; only validated relative paths and structured IDs are sent.",
    `Maximum payload: ${input.maxPayloadBytes} bytes (single finding only).`,
    "Retention: the provider receives only the allowlisted payload above and processes it under its own retention/training terms; review those terms before continuing. ChangeImpact makes no claim about a specific provider's data practices.",
    "",
  ].join("\n");
}

async function promptYesNo(): Promise<boolean> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await readline.question("Record this consent? [y/N] ");
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    readline.close();
  }
}

function parseProviderKindFlag(raw: string | undefined): ProviderKind | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "remote" && raw !== "local") {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported --provider-kind "${sanitizeTerminal(raw).slice(0, 32)}". Use "remote" or "local".`,
    );
  }
  return raw;
}

/**
 * `ai consent` surface (ADR-032 items 5/9, R-A/R-D/R-F/R-K): gates first,
 * full preview, explicit acceptance only (TTY prompt or --yes); a
 * non-interactive invocation without --yes records nothing.
 */
export async function executeAiConsent(
  options: AiConsentCommandOptions = {},
): Promise<number> {
  // Captured at entry (HIGH-1/R-L): a revocation performed while the user
  // reads the preview must defeat this grant's resurrection guard.
  const startedAt = new Date();
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  if (options.repo === undefined || options.repo.length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --repo <path> option is required for the ai consent command.",
    );
  }
  if (
    options.maxPayloadBytes !== undefined &&
    (options.maxPayloadBytes < 1024 || options.maxPayloadBytes > 65536)
  ) {
    throw new ChangeImpactError(
      "E_AI_PROVIDER_CONFIG",
      "AI consent payload budget is out of range (1024..65536 bytes).",
    );
  }
  // Flag-overridden env fields skip env parsing (M4/R-D precedence).
  const overridden = new Set<"providerKind" | "maxPayloadBytes">();
  if (options.providerKind !== undefined) overridden.add("providerKind");
  if (options.maxPayloadBytes !== undefined) overridden.add("maxPayloadBytes");
  const envSettings = resolveAiEnvSettings(
    options.env ?? process.env,
    process.platform,
    overridden,
  );
  assertFeatureGates(envSettings);
  const providerKind = parseProviderKindFlag(options.providerKind);
  const settings = resolveProviderSettings(
    {
      ...(providerKind !== undefined ? { providerKind } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.maxPayloadBytes !== undefined
        ? { maxPayloadBytes: options.maxPayloadBytes }
        : {}),
    },
    envSettings,
  );
  const identity = consentIdentityFor(settings);
  const { root, repositoryId } = await resolveRepositoryIdForPath(options.repo);
  await assertConfigDirOutsideRepo(envSettings.configDir, root);

  const preview = formatConsentPreview({
    repositoryId,
    providerId: identity.providerId,
    providerKind: identity.providerKind,
    endpointIdentity: identity.endpointIdentity,
    modelId: identity.modelId,
    maxPayloadBytes: settings.maxPayloadBytes,
  });
  // Per-line sanitization (MEDIUM-1): whole-string would mangle newlines.
  print(preview.split("\n").map(sanitizeTerminal).join("\n"));

  let accepted: boolean;
  if (options.yes === true) {
    accepted = true;
  } else if (options.confirm !== undefined) {
    accepted = await options.confirm(preview);
  } else if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
    accepted = await promptYesNo();
  } else {
    throw new ChangeImpactError(
      "E_USAGE",
      "Recording AI consent requires an interactive terminal or --yes.",
    );
  }
  if (!accepted) {
    print("Consent not recorded.\n");
    return 0;
  }
  await grantConsent(
    envSettings.configDir,
    {
      repositoryId,
      providerKind: identity.providerKind,
      providerId: identity.providerId,
      endpointIdentity: identity.endpointIdentity,
      modelId: identity.modelId,
      promptVersion: EXPLAIN_PROMPT_VERSION,
      maxPayloadBytes: settings.maxPayloadBytes,
      retentionAcknowledged: true,
    },
    { startedAt },
  );
  print(
    `${sanitizeTerminal(
      `Consent recorded for repository ${repositoryId}. Revoke it any time with: changeimpact ai revoke --repo ${options.repo}`,
    )}\n`,
  );
  return 0;
}

/**
 * `ai revoke` surface: never gated by feature/workspace settings (the
 * safety operation must always be reachable offline); no network.
 */
export async function executeAiRevoke(
  options: AiRevokeCommandOptions = {},
): Promise<number> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  const hasRepo = options.repo !== undefined && options.repo.length > 0;
  const hasId = options.repositoryId !== undefined && options.repositoryId.length > 0;
  if (!hasRepo && !hasId) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The ai revoke command requires --repo <path> or --repository-id <hex64>.",
    );
  }
  if (hasId && !/^[a-f0-9]{64}$/u.test(options.repositoryId ?? "")) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --repository-id value must be a 64-character lowercase hex identity.",
    );
  }
  // Revoke resolves ONLY the config directory (HIGH-2/R-L): unrelated
  // provider env vars (garbage kind/timeouts) must never block the safety
  // operation, and feature/workspace gates never apply here.
  const configDir = resolveConfigDir(options.env ?? process.env);
  let repositoryId = options.repositoryId;
  if (hasRepo) {
    const resolved = await resolveRepositoryIdForPath(options.repo ?? "");
    if (hasId && repositoryId !== resolved.repositoryId) {
      throw new ChangeImpactError(
        "E_USAGE",
        "The --repo and --repository-id values do not match.",
      );
    }
    repositoryId = resolved.repositoryId;
    await assertConfigDirOutsideRepo(configDir, resolved.root);
  }
  const result = await revokeConsent(configDir, repositoryId ?? "");
  if (result.resetCorruptStore) {
    print(
      "Stored AI consent was unreadable and has been reset; no consent remains for this repository.\n",
    );
  } else if (result.revoked) {
    print(`AI consent revoked for repository ${repositoryId}.\n`);
  } else if (result.alreadyRevoked) {
    print(`AI consent was already revoked for repository ${repositoryId}.\n`);
  } else {
    print("No AI consent record found for this repository.\n");
  }
  return 0;
}

const REPORT_HARD_MAX_BYTES = 64 * 1024 * 1024;

async function readReportFile(reportPath: string): Promise<string> {
  const resolvedPath = path.resolve(reportPath);
  const preStat = await fs.stat(resolvedPath).catch(() => undefined);
  if (preStat === undefined) {
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Report file is not accessible: ${reportPath}`,
    );
  }
  if (!preStat.isFile()) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Report path is not a file: ${reportPath}`,
    );
  }
  let handle;
  try {
    handle = await fs.open(resolvedPath, "r");
  } catch {
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Report file is not accessible: ${reportPath}`,
    );
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new ChangeImpactError(
        "E_USAGE",
        `Report path is not a file: ${reportPath}`,
      );
    }
    if (stat.size > REPORT_HARD_MAX_BYTES) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Report artifact exceeds the ${REPORT_HARD_MAX_BYTES}-byte hard cap.`,
      );
    }
    const bytes = await handle.readFile();
    if (bytes.length > REPORT_HARD_MAX_BYTES) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Report artifact exceeds the ${REPORT_HARD_MAX_BYTES}-byte hard cap.`,
      );
    }
    return bytes.toString("utf8");
  } catch (error) {
    if (isChangeImpactError(error)) throw error;
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Report file is not accessible: ${reportPath}`,
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface ExplainCommandOptions {
  run?: string;
  finding?: string;
  dryRun?: boolean;
  allowAi?: boolean;
  noNetwork?: boolean;
  fallback?: boolean;
  format?: string;
  out?: string;
  repo?: string;
  providerKind?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxPayloadBytes?: number;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
  /** Test seam: replaces provider construction (gates still enforced). */
  providerOverride?: ExplanationProvider;
}

export interface ExplainExecutionResult {
  readonly artifact: AiExplanationArtifact | null;
  readonly dryRun: BuiltPayload | null;
}

function overriddenEnvFields(
  options: ExplainCommandOptions,
): Set<AiEnvField> {
  const fields = new Set<AiEnvField>();
  if (options.providerKind !== undefined) fields.add("providerKind");
  if (options.timeoutMs !== undefined) fields.add("timeoutMs");
  if (options.maxResponseBytes !== undefined) fields.add("maxResponseBytes");
  if (options.maxPayloadBytes !== undefined) fields.add("maxPayloadBytes");
  return fields;
}

/**
 * `explain` surface (ADR-032 items 3/5/8/9): deterministic fallback by
 * default, dry-run preview with no network, or the full four-gate AI
 * chain (feature → workspace → recorded consent → invocation). AI output
 * is a separate artifact; the report bytes are never modified.
 */
export async function executeExplain(
  options: ExplainCommandOptions = {},
): Promise<ExplainExecutionResult> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  const modeCount =
    (options.dryRun === true ? 1 : 0) +
    (options.allowAi === true ? 1 : 0) +
    (options.fallback === true ? 1 : 0);
  if (modeCount > 1) {
    throw new ChangeImpactError(
      "E_USAGE",
      "Use only one of --dry-run, --allow-ai, or --fallback.",
    );
  }
  if (options.run === undefined || options.run.length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --run <report.json> option is required for the explain command.",
    );
  }
  if (options.finding === undefined || options.finding.length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --finding <id> option is required for the explain command.",
    );
  }
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported format "${format}". Use "text" or "json".`,
    );
  }

  const reportText = await readReportFile(options.run);
  let report: ImpactReport;
  try {
    report = parseImpactReport(JSON.parse(reportText) as unknown);
  } catch {
    throw new ChangeImpactError(
      "E_SCHEMA",
      "Report failed validation against the impact-report schema.",
    );
  }

  const writeOutput = async (output: string): Promise<void> => {
    if (options.out !== undefined) {
      await fs.writeFile(path.resolve(options.out), output, "utf8");
      process.stderr.write(`Wrote ${options.out}\n`);
    } else {
      print(output);
    }
  };

  if (options.dryRun === true) {
    // Tolerant settings resolution (LOW-2): broken provider env must not
    // block a local preview; only the payload budget matters here.
    let envSettings: AiEnvSettings | undefined;
    try {
      envSettings = resolveAiEnvSettings(
        options.env ?? process.env,
        process.platform,
        overriddenEnvFields(options),
      );
    } catch {
      envSettings = undefined;
    }
    const providerKind = parseProviderKindFlag(options.providerKind);
    const flagSettings = {
      ...(providerKind !== undefined ? { providerKind } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.maxPayloadBytes !== undefined
        ? { maxPayloadBytes: options.maxPayloadBytes }
        : {}),
    };
    const settings =
      envSettings !== undefined
        ? resolveProviderSettings(flagSettings, envSettings)
        : {
            ...flagSettings,
            timeoutMs: options.timeoutMs ?? 30000,
            maxResponseBytes: options.maxResponseBytes ?? 1024 * 1024,
            maxPayloadBytes: options.maxPayloadBytes ?? 16384,
          };
    const built = buildFindingPayload(report, options.finding, {
      maxPayloadBytes: settings.maxPayloadBytes,
    });
    let identity: ConsentIdentity | undefined;
    try {
      identity = consentIdentityFor(settings);
    } catch {
      // Preview stays available without provider configuration (R-D).
    }
    // Consent-budget honesty (MEDIUM-2): if a record exists with a
    // different budget, --allow-ai would fail exact-match — warn here.
    let consentWarning: string | undefined;
    if (envSettings !== undefined) {
      try {
        const store = await loadConsentStore(envSettings.configDir);
        const record = store.records.find(
          (entry) => entry.repositoryId === report.scan.repositoryId,
        );
        if (
          record !== undefined &&
          record.maxPayloadBytes !== settings.maxPayloadBytes
        ) {
          consentWarning = `Warning: consented payload budget is ${record.maxPayloadBytes} bytes but configured is ${settings.maxPayloadBytes}; --allow-ai would fail the consent check.`;
        }
      } catch {
        // Read-only best effort; preview must not fail on store state.
      }
    }
    if (format === "json") {
      await writeOutput(
        `${JSON.stringify(
          {
            dryRun: true,
            providerId: identity?.providerId ?? null,
            endpointIdentity: identity?.endpointIdentity ?? null,
            model: identity?.modelId ?? null,
            configuredBudgetBytes: settings.maxPayloadBytes,
            ...(consentWarning !== undefined
              ? { consentWarning }
              : {}),
            preview: built.preview,
            payload: built.payload,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      await writeOutput(
        formatDryRunPreview(
          built.preview,
          built.serialized,
          settings.maxPayloadBytes,
          {
            providerLine:
              identity !== undefined
                ? `Provider: ${identity.providerId} (${identity.providerKind} endpoint)`
                : "Provider: not fully configured (kind/base-url/model)",
            endpointLine:
              identity !== undefined
                ? `Endpoint: ${identity.endpointIdentity}`
                : "Endpoint: -",
            modelLine:
              identity !== undefined ? `Model: ${identity.modelId}` : "Model: -",
          },
          consentWarning,
        ),
      );
    }
    return { artifact: null, dryRun: built };
  }

  if (options.allowAi !== true) {
    const artifact = buildFallbackExplanation(report, options.finding);
    await writeOutput(
      format === "json"
        ? serializeExplanation(artifact)
        : formatExplanationText(artifact),
    );
    return { artifact, dryRun: null };
  }

  // ADR-034 R-D/A9: explicit offline check before any provider work.
  if (
    options.noNetwork === true ||
    (options.env ?? process.env)["CHANGEIMPACT_NO_NETWORK"] === "1"
  ) {
    throw noNetworkError();
  }

  // Four-gate AI chain. Order: feature → workspace → consent → invocation
  // already asserted by the explicit --allow-ai flag reaching this branch.
  // Gate env vars are checked BEFORE full env parsing (LOW-3) so garbage
  // provider settings cannot mask a disabled-feature outcome.
  const rawEnv = options.env ?? process.env;
  if (rawEnv["CHANGEIMPACT_AI_ENABLED"] !== "1") {
    throw new ChangeImpactError(
      "E_AI_DISABLED",
      "AI features are disabled (CHANGEIMPACT_AI_ENABLED is not 1).",
      { reason: "feature-disabled" },
    );
  }
  if (rawEnv["CHANGEIMPACT_AI_WORKSPACE_POLICY"] !== "allow") {
    throw new ChangeImpactError(
      "E_AI_DISABLED",
      "AI features are not allowed by workspace policy.",
      { reason: "workspace-denied" },
    );
  }
  const envSettings = resolveAiEnvSettings(
    options.env ?? process.env,
    process.platform,
    overriddenEnvFields(options),
  );
  assertFeatureGates(envSettings);
  const providerKind = parseProviderKindFlag(options.providerKind);
  const settings = resolveProviderSettings(
    {
      ...(providerKind !== undefined ? { providerKind } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxResponseBytes !== undefined
        ? { maxResponseBytes: options.maxResponseBytes }
        : {}),
      ...(options.maxPayloadBytes !== undefined
        ? { maxPayloadBytes: options.maxPayloadBytes }
        : {}),
    },
    envSettings,
  );
  const identity = consentIdentityFor(settings);

  const repositoryId = report.scan.repositoryId;
  if (options.repo !== undefined && options.repo.length > 0) {
    const resolved = await resolveRepositoryIdForPath(options.repo);
    if (resolved.repositoryId !== repositoryId) {
      throw new ChangeImpactError(
        "E_AI_CONSENT_REQUIRED",
        "Valid recorded AI consent is required for this repository and provider.",
        { reason: "repository-mismatch" },
      );
    }
    await assertConfigDirOutsideRepo(envSettings.configDir, resolved.root);
  }
  await checkConsent(envSettings.configDir, {
    repositoryId,
    providerKind: identity.providerKind,
    providerId: identity.providerId,
    endpointIdentity: identity.endpointIdentity,
    modelId: identity.modelId,
    promptVersion: EXPLAIN_PROMPT_VERSION,
    maxPayloadBytes: settings.maxPayloadBytes,
  });

  // Test seam (LOW-1): an override must present the consent-bound
  // identity exactly, never an unrelated provider/model/endpoint.
  if (options.providerOverride !== undefined) {
    const override = options.providerOverride;
    if (
      override.id !== identity.providerId ||
      override.kind !== identity.providerKind ||
      override.endpointIdentity !== identity.endpointIdentity ||
      override.model !== identity.modelId
    ) {
      throw new ChangeImpactError(
        "E_AI_PROVIDER_CONFIG",
        "Provider override does not match the configured consent identity.",
      );
    }
    // Factory-equivalent validation (LOW-1): bounds and remote-key
    // presence are enforced for overrides exactly as for the factory.
    const configCheck = ProviderConfigSchema.safeParse({
      kind: identity.providerKind,
      baseUrl: settings.baseUrl ?? "",
      model: identity.modelId,
      timeoutMs: settings.timeoutMs,
      maxResponseBytes: settings.maxResponseBytes,
    });
    if (!configCheck.success) {
      throw new ChangeImpactError(
        "E_AI_PROVIDER_CONFIG",
        "AI provider configuration is invalid.",
      );
    }
    if (identity.providerKind === "remote" && envSettings.apiKey === undefined) {
      throw new ChangeImpactError(
        "E_AI_PROVIDER_CONFIG",
        "Remote AI provider requires an API key.",
      );
    }
  }
  const provider =
    options.providerOverride ??
    createOpenAiCompatibleProvider(
      {
        kind: identity.providerKind,
        baseUrl: settings.baseUrl ?? "",
        model: identity.modelId,
        timeoutMs: settings.timeoutMs,
        maxResponseBytes: settings.maxResponseBytes,
      },
      {
        ...(envSettings.apiKey !== undefined
          ? { apiKey: envSettings.apiKey }
          : {}),
      },
    );
  const artifact = await explainFindingWithProvider(report, options.finding, provider, {
    maxPayloadBytes: settings.maxPayloadBytes,
  });
  await writeOutput(
    format === "json"
      ? serializeExplanation(artifact)
      : formatExplanationText(artifact),
  );
  return { artifact, dryRun: null };
}

const SERVER_TOKEN_SCOPES = [
  "repo:read",
  "analysis:run",
  "report:read",
  "ai:invoke",
  "admin",
] as const;

export interface ServerTokenCreateOptions {
  scopes?: string;
  label?: string;
  expiresDays?: number;
  dataDir?: string;
  databaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
  audit?: (line: string) => void;
}

export interface ServerTokenListOptions {
  dataDir?: string;
  databaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
}

export interface ServerTokenRevokeOptions {
  tokenId?: string;
  dataDir?: string;
  databaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
  audit?: (line: string) => void;
}

type TokenStoreHandle = TokenAdminStore &
  ServerStore & { close?: () => Promise<void> };

/**
 * Token administration store selection (ADR-035 A4): explicit
 * `--database-url` (or CHANGEIMPACT_STORAGE=postgres + DATABASE_URL)
 * targets PostgreSQL — the documented first-admin bootstrap against a
 * fresh deployment; otherwise the local file store. The Postgres
 * adapter is imported lazily so ordinary standalone CLI use never
 * loads Prisma/pg.
 */
/**
 * Shared PostgreSQL selection for server administration commands:
 * explicit `--database-url`, else CHANGEIMPACT_STORAGE=postgres +
 * DATABASE_URL. Unknown storage values fail closed (a typo must
 * never silently fall back to the file store).
 */
function resolvePostgresUrl(
  options: { databaseUrl?: string },
  env: NodeJS.ProcessEnv,
): string | undefined {
  const storageEnv = env["CHANGEIMPACT_STORAGE"] ?? "";
  if (
    storageEnv.length > 0 &&
    storageEnv !== "file" &&
    storageEnv !== "postgres"
  ) {
    throw new ChangeImpactError(
      "E_USAGE",
      "CHANGEIMPACT_STORAGE must be \"file\" or \"postgres\".",
    );
  }
  if (
    options.databaseUrl !== undefined &&
    options.databaseUrl.trim().length > 0
  ) {
    return options.databaseUrl;
  }
  if (storageEnv === "postgres") {
    const url = env["DATABASE_URL"];
    if (url === undefined || url.trim().length === 0) {
      throw new ChangeImpactError(
        "E_USAGE",
        "DATABASE_URL is required for PostgreSQL storage.",
      );
    }
    return url;
  }
  return undefined;
}

async function serverStoreFor(options: {
  dataDir?: string;
  databaseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<TokenStoreHandle> {
  const env = options.env ?? process.env;
  let dataDir: string | undefined;
  if (options.dataDir !== undefined && options.dataDir.length > 0) {
    if (!path.isAbsolute(options.dataDir)) {
      throw new ChangeImpactError(
        "E_USAGE",
        "The --data-dir value must be an absolute path.",
      );
    }
    dataDir = options.dataDir;
  }
  const url = resolvePostgresUrl(options, env);
  if (url !== undefined) {
    const { PostgresServerStore } =
      await import("@changeimpact/postgres-store");
    return new PostgresServerStore({
      connectionString: url,
      // Token administration never touches artifacts, so no local
      // data dir is required (or resolved) on this path.
      dataDir: dataDir ?? "",
    });
  }
  return new FileServerStore(dataDir ?? resolveServerDataDir(env));
}

async function withTokenStore<T>(
  options: {
    dataDir?: string;
    databaseUrl?: string;
    env?: NodeJS.ProcessEnv;
  },
  fn: (store: TokenStoreHandle) => Promise<T>,
): Promise<T> {
  const store = await serverStoreFor(options);
  try {
    return await fn(store);
  } finally {
    await store.close?.().catch(() => undefined);
  }
}

function serverAudit(
  options: { audit?: (line: string) => void },
  event: Record<string, unknown>,
): void {
  const line = JSON.stringify(event);
  if (options.audit !== undefined) options.audit(line);
  else process.stderr.write(`${line}\n`);
}

function parseServerScopes(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --scopes option is required (comma-separated, no default).",
    );
  }
  const scopes = raw
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
  const allowed = new Set<string>(SERVER_TOKEN_SCOPES);
  if (
    scopes.length === 0 ||
    scopes.some((scope) => !allowed.has(scope))
  ) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported scope in "${sanitizeTerminal(raw).slice(0, 64)}". Use: ${SERVER_TOKEN_SCOPES.join(", ")}.`,
    );
  }
  return [...new Set(scopes)];
}

/**
 * `server token create` (ADR-033 R-B): explicit local admin action. The
 * raw token is printed ONCE; only its SHA-256 hash is persisted.
 */
export async function executeServerTokenCreate(
  options: ServerTokenCreateOptions = {},
): Promise<{ tokenId: string; rawToken: string; scopes: string[] }> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  const scopes = parseServerScopes(options.scopes);
  if (
    options.expiresDays !== undefined &&
    (!Number.isSafeInteger(options.expiresDays) ||
      options.expiresDays < 1 ||
      options.expiresDays > 3650)
  ) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --expires-days value must be between 1 and 3650.",
    );
  }
  return withTokenStore(options, async (store) => {
    const meta = await store.init();
    const expiresAt =
      options.expiresDays !== undefined
        ? new Date(
            Date.now() + options.expiresDays * 24 * 60 * 60 * 1000,
          ).toISOString()
        : null;
    const created = await store.createToken({
      workspaceId: meta.workspaceId,
      scopes,
      label: options.label ?? null,
      expiresAt,
    });
    serverAudit(options, {
      event: "token.created",
      tokenId: created.record.tokenId,
      workspaceId: meta.workspaceId,
      scopes,
    });
    await store
      .recordAuditEvent?.({
        event: "token.created",
        workspaceId: meta.workspaceId,
        tokenId: created.record.tokenId,
        actor: "cli",
        data: { scopes },
      })
      .catch(() => undefined);
    print(`Token: ${created.rawToken}\n`);
    print(`Token ID: ${created.record.tokenId}\n`);
    print(`Scopes: ${scopes.join(",")}\n`);
    print("Store this token now — it will not be shown again.\n");
    return {
      tokenId: created.record.tokenId,
      rawToken: created.rawToken,
      scopes,
    };
  });
}

export async function executeServerTokenList(
  options: ServerTokenListOptions = {},
): Promise<number> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  return withTokenStore(options, async (store) => {
    const meta = await store.init();
    const tokens = await store.listTokens(meta.workspaceId);
    if (tokens.length === 0) {
      print("No tokens.\n");
      return 0;
    }
    for (const record of tokens) {
      print(
        `${record.tokenId} scopes=${record.scopes.join(",")} label=${sanitizeTerminal(record.label ?? "-")} created=${record.createdAt} expires=${record.expiresAt ?? "never"} revoked=${record.revokedAt ?? "-"}\n`,
      );
    }
    return 0;
  });
}

export async function executeServerTokenRevoke(
  options: ServerTokenRevokeOptions = {},
): Promise<number> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  if (options.tokenId === undefined || options.tokenId.length === 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --token-id option is required for server token revoke.",
    );
  }
  const tokenId = options.tokenId;
  return withTokenStore(options, async (store) => {
    const meta = await store.init();
    const revoked = await store.revokeToken(meta.workspaceId, tokenId);
    // Echo/audit only well-formed ids: never reflect arbitrary pasted input
    // (a mistakenly pasted raw token must not land in stdout or audit).
    const displayId = /^[0-9a-f-]{36}$/iu.test(tokenId)
      ? tokenId
      : "(invalid id)";
    serverAudit(options, {
      event: "token.revoked",
      tokenId: displayId,
      workspaceId: meta.workspaceId,
      revoked,
    });
    if (revoked) {
      await store
        .recordAuditEvent?.({
          event: "token.revoked",
          workspaceId: meta.workspaceId,
          tokenId: displayId,
          actor: "cli",
        })
        .catch(() => undefined);
    }
    print(
      revoked
        ? `Token ${displayId} revoked.\n`
        : `No active token ${displayId} found.\n`,
    );
    return 0;
  });
}

export interface ServerMigrateStorageOptions {
  /** File store data directory (default: resolved server data dir). */
  source?: string;
  databaseUrl?: string;
  dryRun?: boolean;
  apply?: boolean;
  manifest?: string;
  env?: NodeJS.ProcessEnv;
  print?: (text: string) => void;
}

/**
 * `server migrate-storage` (ADR-035 R-C/A5): import a quiesced file
 * store into PostgreSQL. The source is never modified; artifacts are
 * published into the same data-dir tree the PostgreSQL server will
 * serve (hash-verified in place), so point the target server at the
 * same data directory. Prints the JSON manifest (counts and
 * conflicts only — no paths, secrets, or record content).
 */
export async function executeServerMigrateStorage(
  options: ServerMigrateStorageOptions = {},
): Promise<FileStoreMigrationManifest> {
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  if (options.dryRun === true && options.apply === true) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --dry-run and --apply options are mutually exclusive.",
    );
  }
  if (options.dryRun !== true && options.apply !== true) {
    throw new ChangeImpactError(
      "E_USAGE",
      "One of --dry-run or --apply is required.",
    );
  }
  const env = options.env ?? process.env;
  let sourceDir: string;
  if (options.source !== undefined && options.source.length > 0) {
    if (!path.isAbsolute(options.source)) {
      throw new ChangeImpactError(
        "E_USAGE",
        "The --source value must be an absolute path.",
      );
    }
    sourceDir = options.source;
  } else {
    sourceDir = resolveServerDataDir(env);
  }
  const url = resolvePostgresUrl(options, env);
  if (url === undefined) {
    throw new ChangeImpactError(
      "E_USAGE",
      "server migrate-storage requires PostgreSQL: pass --database-url or set CHANGEIMPACT_STORAGE=postgres with DATABASE_URL.",
    );
  }
  const { PostgresServerStore } =
    await import("@changeimpact/postgres-store");
  const store = new PostgresServerStore({
    connectionString: url,
    dataDir: sourceDir,
  });
  try {
    const manifest = await store.migrateFromFileStore(sourceDir, {
      dryRun: options.dryRun === true,
    });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    // Print first (LOW-2 review): a manifest-file write failure must
    // never suppress the stdout manifest after a successful apply.
    print(text);
    if (options.manifest !== undefined && options.manifest.length > 0) {
      await fs.writeFile(options.manifest, text, "utf8").catch(() => {
        process.stderr.write(
          `${JSON.stringify({ event: "migrate.manifest_write_failed" })}\n`,
        );
      });
    }
    return manifest;
  } finally {
    await store.close().catch(() => undefined);
  }
}

export interface ServerBackupOptions {
  databaseUrl: string;
  artifactsDir: string;
  out: string;
  print?: (text: string) => void;
}

export async function executeServerBackup(
  options: ServerBackupOptions,
): Promise<ServerBackupManifest> {
  if (!path.isAbsolute(options.artifactsDir)) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --artifacts-dir value must be an absolute path.",
    );
  }
  if (!path.isAbsolute(options.out)) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --out value must be an absolute path.",
    );
  }
  const { createServerBackup } = await import("@changeimpact/postgres-store");
  const manifest = await createServerBackup({
    databaseUrl: options.databaseUrl,
    artifactsDir: options.artifactsDir,
    outputDir: options.out,
  });
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  print(`${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export interface ServerRestoreOptions {
  backup: string;
  targetDatabaseUrl: string;
  artifactsDir: string;
  print?: (text: string) => void;
}

export async function executeServerRestore(
  options: ServerRestoreOptions,
): Promise<RestoreServerBackupResult> {
  if (!path.isAbsolute(options.backup)) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --backup value must be an absolute path.",
    );
  }
  if (!path.isAbsolute(options.artifactsDir)) {
    throw new ChangeImpactError(
      "E_USAGE",
      "The --artifacts-dir value must be an absolute path.",
    );
  }
  const { restoreServerBackup } = await import("@changeimpact/postgres-store");
  const result = await restoreServerBackup({
    backupDir: options.backup,
    targetDatabaseUrl: options.targetDatabaseUrl,
    targetArtifactsDir: options.artifactsDir,
  });
  const print =
    options.print ?? ((text: string) => process.stdout.write(text));
  print(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

const AI_USAGE_CODES = new Set([
  "E_AI_DISABLED",
  "E_AI_CONSENT_REQUIRED",
  "E_AI_PROVIDER_CONFIG",
  "E_AI_POLICY_UNVERIFIED",
]);

function exitCodeFor(error: unknown): number {
  if (isChangeImpactError(error)) {
    if (
      error.code === "E_USAGE" ||
      error.code === "E_REPO_NOT_FOUND" ||
      error.code === "E_REPO_INVALID" ||
      error.code === "E_CONFIG_INVALID" ||
      error.code === "E_CONFIG_UNSUPPORTED" ||
      error.code === "E_NO_NETWORK" ||
      AI_USAGE_CODES.has(error.code)
    ) {
      return 2;
    }
    return 3;
  }
  return 3;
}

function collectListOption(value: string, previous: string[] = []): string[] {
  return [
    ...previous,
    ...value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  ];
}

export async function main(
  argv: readonly string[] = process.argv,
): Promise<number> {
  let policyExitCode = 0;
  let guardInstalled = false;
  const program = new Command();
  program
    .name("changeimpact")
    .description("Local-first repository intelligence for JavaScript and TypeScript")
    .version(CLI_VERSION)
    .exitOverride();

  // Offline guard (ADR-034 R-D): installed by the binary entry only, when
  // the flag, env, or discovered config enables --no-network. Library
  // execute* calls never patch the host process.
  program.hook("preAction", async (_thisCommand, actionCommand) => {
    if (guardInstalled) return;
    const opts = actionCommand.opts() as {
      noNetwork?: boolean;
      config?: string;
    };
    let enabled = opts.noNetwork === true;
    if (!enabled && process.env["CHANGEIMPACT_NO_NETWORK"] === "1") {
      enabled = true;
    }
    if (!enabled) {
      // A8 command matrix: only scan/changes/analyze load config.
      // explain/server/ai/init never discover config for the guard.
      const leaf = actionCommand.name();
      if (leaf === "scan" || leaf === "changes" || leaf === "analyze") {
        try {
          const firstArg = (actionCommand.args as unknown[])[0];
          const file = await discoverCliConfig(
            typeof firstArg === "string" ? firstArg : ".",
            opts.config,
          );
          enabled = file?.noNetwork === true;
        } catch {
          // Config errors surface from the command execution itself.
        }
      }
    }
    if (enabled) {
      installNoNetworkGuard();
      guardInstalled = true;
    }
  });

  program
    .command("scan <path>")
    .description("Scan a repository and produce a deterministic graph summary")
    .option("--format <format>", "output format: text or json", "text")
    .option("--out <file>", "write the report to a file")
    .option("--max-files <count>", "maximum accepted files", parsePositiveInteger)
    .option(
      "--max-directories <count>",
      "maximum visited directories",
      parsePositiveInteger,
    )
    .option(
      "--max-entries <count>",
      "maximum visited files and directories",
      parsePositiveInteger,
    )
    .option(
      "--max-file-bytes <bytes>",
      "maximum size of a single file",
      parsePositiveInteger,
    )
    .option(
      "--max-total-bytes <bytes>",
      "maximum total size of accepted files",
      parsePositiveInteger,
    )
    .option("--max-depth <depth>", "maximum directory depth", parsePositiveInteger)
    .option("--config <path>", "explicit config file (json or statically-parsed ts)")
    .option("--include <glob>", "only scan matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--exclude <glob>", "exclude matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--no-network", "disable outbound network access for this process")
    .action(async (root: string, options: ScanCommandOptions) => {
      await executeScan(root, options);
    });

  program
    .command("init [path]")
    .description("Write a starter changeimpact.config.json (never overwrites without --force)")
    .option("--force", "overwrite an existing configuration")
    .option("--ts", "write changeimpact.config.ts instead of JSON")
    .option("--github-actions [ref]", "also write a pinned GitHub Actions CI workflow (optional full-SHA ref pin)")
    .action(async (target: string | undefined, options: { force?: boolean; ts?: boolean; githubActions?: boolean | string }) => {
      await executeInit(target ?? ".", {
        force: options.force === true,
        ts: options.ts === true,
        githubActions: options.githubActions !== undefined,
        ...(typeof options.githubActions === "string"
          ? { githubActionsRef: options.githubActions }
          : {}),
      });
    });

  program
    .command("changes <path>")
    .description("Compare two revisions (or the working tree) and produce a change report")
    .requiredOption("--base <ref>", "base revision to compare from")
    .option("--head <ref>", "head revision (default: HEAD)")
    .option("--worktree", "analyze the working tree as head (WORKING_TREE)")
    .option(
      "--comparison <mode>",
      "comparison mode: merge-base or direct (default: merge-base)",
    )
    .option("--format <format>", "output format: text or json", "text")
    .option("--out <file>", "write the report to a file")
    .option("--include-untracked", "include untracked files for worktree head")
    .option("--config <path>", "explicit config file (json or statically-parsed ts)")
    .option("--include <glob>", "only scan matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--exclude <glob>", "exclude matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--no-network", "disable outbound network access for this process")
    .action(async (root: string, options: ChangesCommandOptions) => {
      await executeChanges(root, options);
    });

  program
    .command("analyze <path>")
    .description("Analyze blast radius between two revisions (or the working tree)")
    .requiredOption("--base <ref>", "base revision to compare from")
    .option("--head <ref>", "head revision (default: HEAD)")
    .option("--worktree", "analyze the working tree as head (WORKING_TREE)")
    .option(
      "--comparison <mode>",
      "comparison mode: merge-base or direct (default: merge-base)",
    )
    .option("--format <format>", "output format: text, json, or md", "text")
    .option("--out <file>", "write the report to a file")
    .option("--include-untracked", "include untracked files for worktree head")
    .option("--coverage <file>", "supplied Istanbul/V8 coverage JSON artifact")
    .option(
      "--fail-on <band>",
      "exit 1 when any assessed finding is at or above this risk band (low|medium|high|critical); partial/unassessed also fails",
    )
    .option("--config <path>", "explicit config file (json or statically-parsed ts)")
    .option("--include <glob>", "only scan matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--exclude <glob>", "exclude matching root-relative POSIX globs (repeatable, comma-separated)", collectListOption)
    .option("--changed-only", "project text/md output to findings in changed files (full analysis retained)")
    .option("--no-network", "disable outbound network access for this process")
    .action(async (root: string, options: ChangesCommandOptions) => {
      const outcome = await executeAnalyze(root, options);
      policyExitCode = outcome.exitCode;
    });

  const aiCommand = program
    .command("ai")
    .description("AI consent management (explicit, recorded, revocable — ADR-032)");
  aiCommand
    .command("consent")
    .description("Record per-repository AI consent after reviewing the preview")
    .requiredOption("--repo <path>", "repository checkout to record consent for")
    .option("--provider-kind <kind>", "provider kind: remote or local")
    .option("--base-url <url>", "provider base URL")
    .option("--model <id>", "provider model identifier")
    .option(
      "--max-payload-bytes <bytes>",
      "maximum payload budget in bytes",
      parsePositiveInteger,
    )
    .option("--yes", "record consent without an interactive prompt")
    .action(async (options: AiConsentCommandOptions) => {
      await executeAiConsent(options);
    });
  aiCommand
    .command("revoke")
    .description("Revoke recorded AI consent for a repository (offline)")
    .option("--repo <path>", "repository checkout to revoke consent for")
    .option(
      "--repository-id <hex64>",
      "consent repository identity (escape hatch when discovery fails)",
    )
    .action(async (options: AiRevokeCommandOptions) => {
      await executeAiRevoke(options);
    });

  program
    .command("explain")
    .description("Explain one finding from an impact report (deterministic fallback by default; AI only with --allow-ai and recorded consent)")
    .requiredOption("--run <report.json>", "impact report JSON artifact")
    .requiredOption("--finding <id>", "finding ID to explain")
    .option("--dry-run", "preview the exact AI payload; no provider request")
    .option("--allow-ai", "request a provider explanation (consent-gated)")
    .option("--fallback", "deterministic offline explanation")
    .option("--format <format>", "output format: text or json", "text")
    .option("--out <file>", "write the explanation to a file")
    .option("--repo <path>", "repository checkout (consent identity check; --allow-ai only)")
    .option("--provider-kind <kind>", "provider kind: remote or local")
    .option("--base-url <url>", "provider base URL")
    .option("--model <id>", "provider model identifier")
    .option("--timeout-ms <ms>", "provider timeout in milliseconds", parsePositiveInteger)
    .option(
      "--max-response-bytes <bytes>",
      "maximum provider response size in bytes",
      parsePositiveInteger,
    )
    .option(
      "--max-payload-bytes <bytes>",
      "maximum payload budget in bytes",
      parsePositiveInteger,
    )
    .option("--no-network", "disable outbound network access (blocks --allow-ai provider calls)")
    .action(async (options: ExplainCommandOptions) => {
      await executeExplain(options);
    });

  const serverCommand = program
    .command("server")
    .description("Local server administration (tokens are shown once)");
  const tokenCommand = serverCommand
    .command("token")
    .description("Manage API bearer tokens (hashes only at rest)");
  tokenCommand
    .command("create")
    .description("Create a token (raw secret printed once)")
    .requiredOption(
      "--scopes <list>",
      "comma-separated scopes (no default; admin is never implicit)",
    )
    .option("--label <label>", "human-readable token label")
    .option(
      "--expires-days <days>",
      "expire after N days (default: never)",
      parsePositiveInteger,
    )
    .option("--data-dir <path>", "server data directory (default: resolved)")
    .option(
      "--database-url <url>",
      "PostgreSQL connection string (or CHANGEIMPACT_STORAGE=postgres + DATABASE_URL)",
    )
    .action(async (options: ServerTokenCreateOptions) => {
      await executeServerTokenCreate(options);
    });
  tokenCommand
    .command("list")
    .description("List tokens (ids and scopes only)")
    .option("--data-dir <path>", "server data directory (default: resolved)")
    .option(
      "--database-url <url>",
      "PostgreSQL connection string (or CHANGEIMPACT_STORAGE=postgres + DATABASE_URL)",
    )
    .action(async (options: ServerTokenListOptions) => {
      await executeServerTokenList(options);
    });
  tokenCommand
    .command("revoke")
    .description("Revoke a token by id")
    .requiredOption("--token-id <id>", "token id to revoke")
    .option("--data-dir <path>", "server data directory (default: resolved)")
    .option(
      "--database-url <url>",
      "PostgreSQL connection string (or CHANGEIMPACT_STORAGE=postgres + DATABASE_URL)",
    )
    .action(async (options: ServerTokenRevokeOptions) => {
      await executeServerTokenRevoke(options);
    });
  serverCommand
    .command("migrate-storage")
    .description(
      "Import a file-backed server store into PostgreSQL (idempotent; stop the API first, rerun only before PostgreSQL serves traffic, then serve it with the same data directory so artifacts resolve)",
    )
    .option("--source <path>", "file store data directory (default: resolved)")
    .option(
      "--database-url <url>",
      "PostgreSQL connection string (or CHANGEIMPACT_STORAGE=postgres + DATABASE_URL)",
    )
    .option("--dry-run", "validate and report only; write nothing")
    .option("--apply", "perform the import")
    .option("--manifest <path>", "also write the JSON manifest to this file")
    .action(async (options: ServerMigrateStorageOptions) => {
      const manifest = await executeServerMigrateStorage(options);
      if (
        manifest.conflicts.length > 0 ||
        (options.apply === true && !manifest.verified)
      ) {
        throw new ChangeImpactError(
          "E_USAGE",
          "Storage migration did not apply cleanly; see the manifest above.",
        );
      }
    });
  serverCommand
    .command("backup")
    .description(
      "Create a verified PostgreSQL dump + artifact snapshot backup (stop api/worker first; requires pg_dump)",
    )
    .requiredOption("--database-url <url>", "PostgreSQL connection string")
    .requiredOption(
      "--artifacts-dir <path>",
      "absolute artifact store directory (the server data directory)",
    )
    .requiredOption(
      "--out <path>",
      "new absolute output directory for database.dump, artifacts/, manifest.json",
    )
    .action(async (options: ServerBackupOptions) => {
      await executeServerBackup(options);
    });
  serverCommand
    .command("restore")
    .description(
      "Restore a verified backup into a NEW empty PostgreSQL database and artifact directory (requires pg_restore)",
    )
    .requiredOption("--backup <path>", "absolute backup directory")
    .requiredOption(
      "--target-database-url <url>",
      "connection string for the new empty PostgreSQL database",
    )
    .requiredOption(
      "--artifacts-dir <path>",
      "new or empty absolute target artifact directory",
    )
    .action(async (options: ServerRestoreOptions) => {
      await executeServerRestore(options);
    });

  try {
    await program.parseAsync([...argv]);
    return policyExitCode;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) {
        return 0;
      }
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    const message =
      error instanceof Error ? error.message : "Unknown failure.";
    process.stderr.write(`Error: ${message}\n`);
    return exitCodeFor(error);
  }
}

const invokedPath = process.argv[1];

function isDirectInvocation(invoked: string): boolean {
  // npm links bin entries through a symlink on POSIX (node_modules/.bin/
  // changeimpact). Resolve the real path so the guard still matches
  // import.meta.url when the CLI is started through that link.
  try {
    return import.meta.url === pathToFileURL(realpathSync(invoked)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(invoked)).href;
  }
}

if (invokedPath !== undefined && isDirectInvocation(invokedPath)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 3;
    });
}
