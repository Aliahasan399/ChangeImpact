#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ChangeImpactError,
  isChangeImpactError,
  type ScanConfigInput,
} from "@changeimpact/core";
import { runChangeAnalysis, runScan } from "@changeimpact/engine";
import {
  buildChangeReport,
  buildImpactReport,
  stringifyChangeReport,
  stringifyImpactReport,
  type ChangeReport,
  type ImpactReport,
} from "@changeimpact/report";
import { Command, CommanderError } from "commander";
import {
  formatChangeSummary,
  formatImpactSummary,
  formatSummary,
} from "./format.js";

export { runScan } from "@changeimpact/engine";
export type { RunScanOptions, RunScanResult } from "@changeimpact/engine";
export {
  runChangeAnalysis,
  type RunChangeAnalysisOptions,
  type RunChangeAnalysisResult,
} from "@changeimpact/engine";

export const CLI_VERSION = "0.1.0";

export interface ScanCommandOptions {
  format?: string;
  out?: string;
  maxFiles?: number;
  maxDirectories?: number;
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
}

function parsePositiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ChangeImpactError(
      "E_USAGE",
      `Expected a positive integer, received: ${value}`,
    );
  }
  return parsed;
}

function buildConfigInput(options: ScanCommandOptions): ScanConfigInput {
  const config: ScanConfigInput = {};
  if (options.maxFiles !== undefined) {
    config.maxFiles = options.maxFiles;
  }
  if (options.maxDirectories !== undefined) {
    config.maxDirectories = options.maxDirectories;
  }
  if (options.maxEntries !== undefined) {
    config.maxEntries = options.maxEntries;
  }
  if (options.maxFileBytes !== undefined) {
    config.maxFileBytes = options.maxFileBytes;
  }
  if (options.maxTotalBytes !== undefined) {
    config.maxTotalBytes = options.maxTotalBytes;
  }
  if (options.maxDepth !== undefined) {
    config.maxDepth = options.maxDepth;
  }
  return config;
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

  const result = await runScan({
    root,
    ...buildConfigInput(options),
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
}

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
): ResolvedRevisionOptions {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") {
    throw new ChangeImpactError(
      "E_USAGE",
      `Unsupported format "${format}". Use "text" or "json".`,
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
) {
  return runChangeAnalysis({
    root,
    base: resolved.base,
    head: resolved.head,
    comparison: resolved.comparison,
    ...(options.includeUntracked === true
      ? { gitConfig: { includeUntracked: true } }
      : {}),
  });
}

/** Thin surface (ADR-023): parse options, run engine, build report, format. */
export async function executeChanges(
  root: string,
  options: ChangesCommandOptions = {},
): Promise<ChangesExecutionResult> {
  const resolved = resolveRevisionOptions(options, "changes");
  const result = await runRevisionAnalysis(root, options, resolved);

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
  readonly report: ImpactReport;
  readonly json: string;
}

/** `analyze` surface (M3-3): same revision resolution, impact report out. */
export async function executeAnalyze(
  root: string,
  options: ChangesCommandOptions = {},
): Promise<AnalyzeExecutionResult> {
  const resolved = resolveRevisionOptions(options, "analyze");
  const result = await runRevisionAnalysis(root, options, resolved);

  const report = buildImpactReport({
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
  });
  const json = stringifyImpactReport(report);

  const output =
    resolved.format === "json"
      ? `${json}\n`
      : `${formatImpactSummary(report, options.out)}\n`;
  if (options.out !== undefined) {
    await fs.writeFile(path.resolve(options.out), output, "utf8");
    process.stderr.write(`Wrote ${options.out}\n`);
  } else {
    process.stdout.write(output);
  }
  return { report, json };
}

function exitCodeFor(error: unknown): number {
  if (isChangeImpactError(error)) {
    if (
      error.code === "E_USAGE" ||
      error.code === "E_REPO_NOT_FOUND" ||
      error.code === "E_REPO_INVALID"
    ) {
      return 2;
    }
    return 3;
  }
  return 3;
}

export async function main(
  argv: readonly string[] = process.argv,
): Promise<number> {
  const program = new Command();
  program
    .name("changeimpact")
    .description("Local-first repository intelligence for JavaScript and TypeScript")
    .version(CLI_VERSION)
    .exitOverride();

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
    .action(async (root: string, options: ScanCommandOptions) => {
      await executeScan(root, options);
    });

  program
    .command("changes <path>")
    .description("Compare two revisions (or the working tree) and produce a change report")
    .requiredOption("--base <ref>", "base revision to compare from")
    .option("--head <ref>", "head revision (default: HEAD)")
    .option("--worktree", "analyze the working tree as head (WORKING_TREE)")
    .option(
      "--comparison <mode>",
      "comparison mode: merge-base or direct",
      "merge-base",
    )
    .option("--format <format>", "output format: text or json", "text")
    .option("--out <file>", "write the report to a file")
    .option("--include-untracked", "include untracked files for worktree head")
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
      "comparison mode: merge-base or direct",
      "merge-base",
    )
    .option("--format <format>", "output format: text or json", "text")
    .option("--out <file>", "write the report to a file")
    .option("--include-untracked", "include untracked files for worktree head")
    .action(async (root: string, options: ChangesCommandOptions) => {
      await executeAnalyze(root, options);
    });

  try {
    await program.parseAsync([...argv]);
    return 0;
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
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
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
