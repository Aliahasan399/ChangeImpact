import { promises as fs } from "node:fs";
import path from "node:path";
import { ChangeImpactError, type ScanConfigInput } from "@changeimpact/core";
import { discoverRepositoryLayout } from "@changeimpact/git-intel";
import ts from "typescript";
import { z } from "zod";

/**
 * CLI configuration (ADR-034 R-A): repository config is untrusted input.
 * JSON is parsed and schema-validated; TypeScript config is statically
 * extracted from a restricted literal grammar — never executed (no
 * import/require/eval/transpile-to-JS execution paths exist here).
 */

export const CLI_CONFIG_MAX_BYTES = 64 * 1024;
export const CLI_CONFIG_MAX_NODES = 10_000;

const patternSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !value.startsWith("!"), "negation patterns are not supported")
  .refine((value) => !value.includes("\\"), "patterns must use forward slashes")
  .refine(
    (value) => !value.startsWith("/") && !/^[A-Za-z]:/u.test(value),
    "patterns must be repository-relative",
  )
  .refine(
    (value) => !value.split("/").includes(".."),
    "patterns must not contain .. segments",
  );

const positiveInt = (max: number) => z.number().int().min(1).max(max);

export const CliConfigSchema = z.strictObject({
  failOn: z.enum(["low", "medium", "high", "critical"]).optional(),
  comparison: z.enum(["merge-base", "direct"]).optional(),
  includeUntracked: z.boolean().optional(),
  include: z.array(patternSchema).max(1000).optional(),
  exclude: z.array(patternSchema).max(1000).optional(),
  changedOnly: z.boolean().optional(),
  noNetwork: z.boolean().optional(),
  maxFiles: positiveInt(1_000_000).optional(),
  maxDirectories: positiveInt(1_000_000).optional(),
  maxEntries: positiveInt(10_000_000).optional(),
  maxFileBytes: positiveInt(1024 * 1024 * 1024).optional(),
  maxTotalBytes: positiveInt(10_000 * 1024 * 1024).optional(),
  maxDepth: positiveInt(256).optional(),
  maxGaps: positiveInt(100_000).optional(),
});

export type CliConfig = z.infer<typeof CliConfigSchema>;

export interface CliFlagValues {
  failOn?: string | undefined;
  comparison?: string | undefined;
  includeUntracked?: boolean | undefined;
  include?: string[] | undefined;
  exclude?: string[] | undefined;
  changedOnly?: boolean | undefined;
  noNetwork?: boolean | undefined;
  maxFiles?: number | undefined;
  maxDirectories?: number | undefined;
  maxEntries?: number | undefined;
  maxFileBytes?: number | undefined;
  maxTotalBytes?: number | undefined;
  maxDepth?: number | undefined;
}

export interface ResolvedCliConfig {
  failOn?: string | undefined;
  comparison?: string | undefined;
  includeUntracked?: boolean | undefined;
  include?: string[] | undefined;
  exclude?: string[] | undefined;
  changedOnly: boolean;
  noNetwork: boolean;
  scanInput: ScanConfigInput;
}

function configInvalid(message: string): ChangeImpactError {
  return new ChangeImpactError("E_CONFIG_INVALID", message);
}

function configUnsupported(message: string): ChangeImpactError {
  return new ChangeImpactError("E_CONFIG_UNSUPPORTED", message);
}

export function validateCliPatterns(
  patterns: readonly string[],
  source: string,
): void {
  for (const pattern of patterns) {
    const parsed = patternSchema.safeParse(pattern);
    if (!parsed.success) {
      throw new ChangeImpactError(
        "E_USAGE",
        `Invalid ${source} pattern "${pattern}": patterns must be non-empty repository-relative POSIX globs without negation.`,
      );
    }
  }
}

function parseCliConfig(value: unknown, sourceName: string): CliConfig {
  const parsed = CliConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue !== undefined ? ` (${issue.path.join(".")})` : "";
    throw configInvalid(
      `Configuration in ${sourceName} is invalid${where}: ${issue?.message ?? "schema mismatch"}.`,
    );
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Static TypeScript extraction (restricted literal grammar, ADR-034 A8)
// ---------------------------------------------------------------------------

function countNodes(node: ts.Node, budget: { count: number }): void {
  budget.count += 1;
  if (budget.count > CLI_CONFIG_MAX_NODES) {
    throw configUnsupported(
      "TypeScript configuration exceeds the maximum supported size.",
    );
  }
  ts.forEachChild(node, (child) => countNodes(child, budget));
}

function literalName(name: ts.PropertyName): string {
  if (ts.isStringLiteral(name) || ts.isIdentifier(name)) return name.text;
  throw configUnsupported(
    "Only plain object keys are supported in TypeScript configuration.",
  );
}

function evalLiteral(
  node: ts.Node,
  declared: ReadonlyMap<string, unknown>,
): unknown {
  if (ts.isParenthesizedExpression(node)) return evalLiteral(node.expression, declared);
  if (ts.isAsExpression(node)) return evalLiteral(node.expression, declared);
  if (ts.isSatisfiesExpression(node)) return evalLiteral(node.expression, declared);
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        throw configUnsupported(
          "Only plain property assignments are supported in TypeScript configuration.",
        );
      }
      const key = literalName(prop.name);
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw configUnsupported(
          `Configuration key "${key}" is not supported in TypeScript configuration.`,
        );
      }
      if (seen.has(key)) {
        throw configUnsupported(
          `Duplicate configuration key "${key}" in TypeScript configuration.`,
        );
      }
      seen.add(key);
      out[key] = evalLiteral(prop.initializer, declared);
    }
    return out;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((element) => {
      if (ts.isSpreadElement(element)) {
        throw configUnsupported(
          "Spreads are not supported in TypeScript configuration.",
        );
      }
      return evalLiteral(element, declared);
    });
  }
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) {
    // node.text normalizes separators/radix; the raw token text does not.
    const raw = node.getText();
    if (!/^\d+(\.\d+)?([eE][+-]?\d+)?$/u.test(raw)) {
      throw configUnsupported(
        "Only plain decimal numeric literals are supported in TypeScript configuration.",
      );
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw configUnsupported("Numeric literal is out of range in TypeScript configuration.");
    }
    return value;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  ) {
    const value = evalLiteral(node.operand, declared);
    return -(value as number);
  }
  void declared;
  throw configUnsupported(
    "Unsupported expression in TypeScript configuration; only literals are supported.",
  );
}

/** Extract the exported config object literal without executing the file. */
export function extractStaticTsConfig(sourceText: string): unknown {
  try {
    return extractStaticTsConfigInner(sourceText);
  } catch (error) {
    if (error instanceof RangeError) {
      throw configUnsupported(
        "TypeScript configuration is too deeply nested or too large to parse safely.",
      );
    }
    throw error;
  }
}

function extractStaticTsConfigInner(sourceText: string): unknown {
  const budget = { count: 0 };
  const sourceFile = ts.createSourceFile(
    "changeimpact.config.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const diagnostics = (
    sourceFile as unknown as { parseDiagnostics?: readonly unknown[] }
  ).parseDiagnostics;
  if (diagnostics !== undefined && diagnostics.length > 0) {
    throw configUnsupported("TypeScript configuration could not be parsed.");
  }
  countNodes(sourceFile, budget);

  const declared = new Map<string, unknown>();
  let exported: unknown;
  let exportCount = 0;
  for (const statement of sourceFile.statements) {
    if (ts.isVariableStatement(statement)) {
      const isConst =
        (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const isDeclare = statement.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.DeclareKeyword,
      );
      if (!isConst || isDeclare) {
        throw configUnsupported(
          "Only const declarations are supported in TypeScript configuration.",
        );
      }
      for (const decl of statement.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
          throw configUnsupported(
            "Only simple const declarations are supported in TypeScript configuration.",
          );
        }
        if (statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          exported = evalLiteral(decl.initializer, declared);
          exportCount += 1;
          declared.set(decl.name.text, exported);
        } else {
          declared.set(decl.name.text, evalLiteral(decl.initializer, declared));
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      exported = ts.isIdentifier(statement.expression)
        ? declared.get(statement.expression.text)
        : evalLiteral(statement.expression, declared);
      if (exported === undefined) {
        throw configUnsupported(
          "Exported configuration is not a declared literal in TypeScript configuration.",
        );
      }
      exportCount += 1;
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (
        clause === undefined ||
        !ts.isNamedExports(clause) ||
        clause.elements.length !== 1
      ) {
        throw configUnsupported(
          "Only a single named config export is supported in TypeScript configuration.",
        );
      }
      const name = clause.elements[0]?.name.text;
      if (name === undefined || !declared.has(name)) {
        throw configUnsupported(
          "Exported configuration name is not a declared literal in TypeScript configuration.",
        );
      }
      exported = declared.get(name);
      exportCount += 1;
      continue;
    }
    throw configUnsupported(
      "Unsupported statement in TypeScript configuration; imports and executable code are not allowed.",
    );
  }
  if (exportCount !== 1 || exported === undefined || typeof exported !== "object") {
    throw configUnsupported(
      "TypeScript configuration must export exactly one config object.",
    );
  }
  return exported;
}

async function readConfigBytes(filePath: string): Promise<string> {
  // Handle-based capped read: the byte cap applies to bytes actually
  // read, never to a stat taken before the read (TOCTOU-safe).
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw configInvalid(
        `Configuration file is not accessible: ${path.basename(filePath)}`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(8192);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > CLI_CONFIG_MAX_BYTES) {
        throw configUnsupported(
          `Configuration file ${path.basename(filePath)} exceeds the maximum supported size.`,
        );
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (
      error instanceof ChangeImpactError &&
      (error.code === "E_CONFIG_INVALID" ||
        error.code === "E_CONFIG_UNSUPPORTED")
    ) {
      throw error;
    }
    throw configInvalid(
      `Configuration file is not accessible: ${path.basename(filePath)}`,
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Discovered config must resolve inside the repository root (symlink
 * confinement; explicit --config paths are the operator's own choice).
 */
async function assertDiscoveredInsideRoot(
  root: string,
  candidate: string,
): Promise<void> {
  const [realRoot, realCandidate] = await Promise.all([
    fs.realpath(root).catch(() => undefined),
    fs.realpath(candidate).catch(() => undefined),
  ]);
  if (realRoot === undefined || realCandidate === undefined) return;
  const rel = path.relative(realRoot, realCandidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw configInvalid(
      `Discovered configuration escapes the repository root: ${path.basename(candidate)}`,
    );
  }
}

export async function loadCliConfigFile(filePath: string): Promise<CliConfig> {
  const base = path.basename(filePath);
  const text = await readConfigBytes(filePath);
  if (filePath.endsWith(".json")) {
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      throw configInvalid(`Configuration in ${base} is not valid JSON.`);
    }
    return parseCliConfig(value, base);
  }
  if (filePath.endsWith(".ts")) {
    return parseCliConfig(extractStaticTsConfig(text), base);
  }
  throw configInvalid(
    `Unsupported configuration file "${base}"; use changeimpact.config.json or changeimpact.config.ts.`,
  );
}

async function fileExists(candidate: string): Promise<boolean> {
  return fs
    .stat(candidate)
    .then((stat) => stat.isFile())
    .catch(() => false);
}

/**
 * Discovery: explicit `--config` wins; else the repository root of the
 * target (target dir itself for non-Git targets, no ancestor search).
 * `changeimpact.config.json` beats `changeimpact.config.ts`.
 */
export async function discoverCliConfig(
  targetPath: string,
  explicitConfigPath?: string,
): Promise<CliConfig | undefined> {
  if (explicitConfigPath !== undefined) {
    return loadCliConfigFile(path.resolve(explicitConfigPath));
  }
  let root: string;
  try {
    root = (await discoverRepositoryLayout(path.resolve(targetPath))).root;
  } catch {
    root = path.resolve(targetPath);
  }
  const jsonPath = path.join(root, "changeimpact.config.json");
  if (await fileExists(jsonPath)) {
    await assertDiscoveredInsideRoot(root, jsonPath);
    return loadCliConfigFile(jsonPath);
  }
  const tsPath = path.join(root, "changeimpact.config.ts");
  if (await fileExists(tsPath)) {
    await assertDiscoveredInsideRoot(root, tsPath);
    return loadCliConfigFile(tsPath);
  }
  return undefined;
}

/** Precedence: defaults < config file < explicit env (FAIL_ON/NO_NETWORK) < flags. */
export function mergeCliConfig(
  file: CliConfig | undefined,
  flags: CliFlagValues,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCliConfig {
  let envFailOn: string | undefined;
  const envFailRaw = env["CHANGEIMPACT_FAIL_ON"];
  if (envFailRaw !== undefined && envFailRaw.length > 0) {
    if (!["low", "medium", "high", "critical"].includes(envFailRaw)) {
      throw configInvalid(
        "CHANGEIMPACT_FAIL_ON must be one of low, medium, high, critical.",
      );
    }
    envFailOn = envFailRaw;
  }
  const envNoNetwork =
    env["CHANGEIMPACT_NO_NETWORK"] === "1" ? true : undefined;

  if (flags.include !== undefined) validateCliPatterns(flags.include, "--include");
  if (flags.exclude !== undefined) validateCliPatterns(flags.exclude, "--exclude");

  const scanInput: ScanConfigInput = {};
  const caps = {
    maxFiles: flags.maxFiles ?? file?.maxFiles,
    maxDirectories: flags.maxDirectories ?? file?.maxDirectories,
    maxEntries: flags.maxEntries ?? file?.maxEntries,
    maxFileBytes: flags.maxFileBytes ?? file?.maxFileBytes,
    maxTotalBytes: flags.maxTotalBytes ?? file?.maxTotalBytes,
    maxDepth: flags.maxDepth ?? file?.maxDepth,
    maxGaps: file?.maxGaps,
  } as ScanConfigInput;
  for (const [key, value] of Object.entries(caps)) {
    if (value !== undefined) {
      (scanInput as Record<string, unknown>)[key] = value;
    }
  }
  const include = flags.include ?? file?.include;
  const exclude = flags.exclude ?? file?.exclude;
  if (include !== undefined) scanInput.include = include;
  if (exclude !== undefined) scanInput.exclude = exclude;

  return {
    failOn: flags.failOn ?? envFailOn ?? file?.failOn,
    comparison: flags.comparison ?? file?.comparison,
    includeUntracked: flags.includeUntracked ?? file?.includeUntracked,
    include,
    exclude,
    changedOnly: flags.changedOnly ?? file?.changedOnly ?? false,
    noNetwork: flags.noNetwork ?? envNoNetwork ?? file?.noNetwork ?? false,
    scanInput,
  };
}

/** Resolve file + env + flags for one command invocation. */
export async function resolveCliConfig(
  targetPath: string,
  flags: CliFlagValues,
  explicitConfigPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedCliConfig> {
  const file = await discoverCliConfig(targetPath, explicitConfigPath);
  return mergeCliConfig(file, flags, env);
}
