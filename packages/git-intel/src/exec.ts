import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ChangeImpactError,
  errorMessage,
  resolveGitConfig,
  type ErrorCode,
  type GitConfig,
  type GitConfigInput,
} from "@changeimpact/core";

/**
 * Global options applied to every Git invocation (ADR-024, layer 1).
 *
 * ADR-024's allowlist plus one documented addition: `diff.external=` is also
 * cleared here so that the key is neutralised even when the repository's config
 * is unreadable or uses a form the parser cannot enumerate -- a belt-and-braces
 * fallback on top of the per-key neutralisation in
 * `gitConfigNeutralizationArgs`.
 */
export const GLOBAL_GIT_CONFIG = [
  "core.hooksPath=",
  "core.pager=",
  "pager.diff=false",
  "core.fsmonitor=false",
  "diff.external=",
  // `git log` must never spawn a repo-configured signature verifier (C1).
  "log.showSignature=false",
] as const;

export const GLOBAL_GIT_FLAGS = ["--no-pager", "--no-optional-locks"] as const;

/** Mirrors `package.json` version; hashed into `analysisId` (ADR-025). */
export const GIT_INTEL_VERSION = "0.1.0";

/** Environment variables that must never reach a Git child process (ADR-024, layer 2). */
export const UNSET_ENV_KEYS = [
  "GIT_EXTERNAL_DIFF",
  "GIT_DIFF_OPTS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
] as const;

/** The only ambient variables copied into the child environment. */
export const PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "SystemRoot",
  "ComSpec",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "PATHEXT",
  "NUMBER_OF_PROCESSORS",
] as const;

export function buildGlobalArgs(): string[] {
  return [
    ...GLOBAL_GIT_CONFIG.flatMap((entry) => ["-c", entry]),
    ...GLOBAL_GIT_FLAGS,
  ];
}

/**
 * Build the exact child environment. Nothing is inherited except the small
 * allowlist below, so repository-controlled GIT_* values cannot survive.
 *
 * `GIT_NO_LAZY_FETCH=1` is a documented addition: it is set to `1` (the
 * recommended-hardening value) because the default `0` permits lazy fetching, a
 * behaviour this read-only client never uses. Forcing `1` removes the default
 * entirely rather than toggling a feature on.
 */
export function sanitizeGitEnv(sandbox: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.HOME = sandbox;
  env.XDG_CONFIG_HOME = sandbox;
  env.USERPROFILE = sandbox;
  env.APPDATA = sandbox;
  env.LOCALAPPDATA = sandbox;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_PAGER = "cat";
  env.GIT_NO_LAZY_FETCH = "1";
  return env;
}

/**
 * Canonical executable identity (ADR-030 §6): the stored path returned here
 * is the realpath-canonicalized absolute path used for both probing and
 * every subsequent spawn, so a symlinked or relative spelling can never
 * substitute a different binary between probe and execution.
 */
function canonicalizeGitExecutable(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    throw new ChangeImpactError(
      "E_GIT_NOT_FOUND",
      "Git executable could not be canonicalized.",
    );
  }
}

export function resolveGitExecutable(explicit?: string): string {
  if (explicit !== undefined) {
    if (!path.isAbsolute(explicit)) {
      throw new ChangeImpactError(
        "E_GIT_NOT_FOUND",
        "Explicit Git executable must be an absolute path.",
      );
    }
    const absolute = explicit;
    if (
      process.platform === "win32" &&
      /\.(?:cmd|bat)$/i.test(absolute)
    ) {
      throw new ChangeImpactError(
        "E_GIT_NOT_FOUND",
        "Batch-file Git wrappers are not permitted.",
      );
    }
    try {
      accessSync(absolute, fsConstants.X_OK);
    } catch {
      throw new ChangeImpactError(
        "E_GIT_NOT_FOUND",
        "Explicit Git executable is not executable.",
      );
    }
    return canonicalizeGitExecutable(absolute);
  }

  const names = process.platform === "win32" ? ["git.exe"] : ["git"];
  const directories = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.length > 0);
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        accessSync(candidate, fsConstants.X_OK);
      } catch {
        continue;
      }
      return canonicalizeGitExecutable(candidate);
    }
  }
  throw new ChangeImpactError("E_GIT_NOT_FOUND", "Git executable was not found.");
}

const OID_PATTERN = /^[a-f0-9]{40}$/i;
const REF_PATTERN = /^(?:refs\/(?:heads|tags)\/)?[A-Za-z0-9._/-]+$/;

export function validateOid(value: string): string {
  if (!OID_PATTERN.test(value)) {
    throw new ChangeImpactError("E_USAGE", "Invalid SHA-1 object identifier.");
  }
  return value.toLowerCase();
}

export function validateRef(value: string): string {
  if (OID_PATTERN.test(value)) {
    return value.toLowerCase();
  }
  if (value.length === 0 || value.length > 256) {
    throw new ChangeImpactError("E_USAGE", "Invalid Git reference.");
  }
  if (
    !REF_PATTERN.test(value) ||
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes(":") ||
    value.includes("\\") ||
    /[\s*?[\]^~]/u.test(value) ||
    value === "@"
  ) {
    throw new ChangeImpactError("E_USAGE", "Invalid Git reference.");
  }
  return value;
}

/** Windows reserved device-name prefixes (ADR-019 path-escape matrix). */
const WINDOWS_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export function validatePathspec(value: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes === 0 || bytes > maxBytes || value.includes("\0")) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Invalid Git pathspec.");
  }
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/u.test(value) ||
    /^[/\\]{2}/u.test(value)
  ) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Absolute pathspec rejected.");
  }
  const segments = value.split(/[\\/]/u);
  if (segments.includes("..")) {
    throw new ChangeImpactError("E_PATH_ESCAPE", "Path traversal rejected.");
  }
  // Windows treats any path segment whose base name before the first dot is a
  // device name as reserved (so `dir\CON.ts` and `LPT1\out` are invalid), while
  // names like `CONSOLE.ts` remain ordinary. POSIX permits `CON` as a filename.
  if (process.platform === "win32") {
    for (const segment of segments) {
      const base = (segment as string).split(".")[0] as string;
      if (WINDOWS_DEVICE_NAMES.has(base.toUpperCase())) {
        throw new ChangeImpactError("E_PATH_ESCAPE", "Windows device path rejected.");
      }
    }
  }
  return value;
}

/** Allowlisted subcommand argv builders (ADR-024, layer 3). */
export function revParseCommitArgs(ref: string): string[] {
  return [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${validateRef(ref)}^{commit}`,
  ];
}

export function revParseTreeArgs(oid: string): string[] {
  return [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${validateOid(oid)}^{tree}`,
  ];
}

export function showObjectFormatArgs(): string[] {
  return ["rev-parse", "--show-object-format"];
}

export function lsTreeArgs(treeOid: string): string[] {
  return ["ls-tree", "-r", "-z", "--long", validateOid(treeOid)];
}

export function catFileBlobArgs(oid: string): string[] {
  return ["cat-file", "blob", validateOid(oid)];
}

export function catFileTypeArgs(oid: string): string[] {
  return ["cat-file", "-t", validateOid(oid)];
}

export function catFileSizeArgs(oid: string): string[] {
  return ["cat-file", "-s", validateOid(oid)];
}

/**
 * Worktree blob identity without writing objects (M2-5): `hash-object`
 * without `-w` only computes the SHA-1 of a worktree file's blob preimage.
 * The path is validated as a pathspec and passed after `--`.
 */
export function hashObjectArgs(displayPath: string, maxBytes: number): string[] {
  return ["hash-object", "--", validatePathspec(displayPath, maxBytes)];
}

/** Stage 3 object-size preflight transport (ADR-030 §11); client lands in T3. */
export function catFileBatchCheckArgs(): string[] {
  return ["cat-file", "--batch-check"];
}

/**
 * Batched blob-content transport (M3-4 performance): one `cat-file --batch`
 * process streams many blob contents for the stdin-fed OID list, replacing
 * per-blob process spawns during virtual snapshot materialization.
 */
export function catFileBatchArgs(): string[] {
  return ["cat-file", "--batch"];
}

/** Is-shallow probe for bounded history (ADR-031 R7). */
export function revParseShallowArgs(): string[] {
  return ["rev-parse", "--is-shallow-repository"];
}

/** Parent-existence probe for the shallow boundary commit (ADR-031 R12). */
export function revParseParentArgs(oid: string): string[] {
  return ["rev-parse", "--verify", "--end-of-options", `${validateOid(oid)}^`];
}

/**
 * Bounded commit-history transport (ADR-031 R7): record-separator-framed
 * `%H` headers plus `-z` raw records, newest-first topo order, validated
 * `-n` bound, pinned head OID, trailing `--`.
 */
export function logHistoryArgs(maxCommits: number, headOid: string): string[] {
  if (!Number.isSafeInteger(maxCommits) || maxCommits < 1 || maxCommits > 1000) {
    throw new ChangeImpactError("E_USAGE", "Invalid maxCommits bound for commit history.");
  }
  return [
    "log",
    "--format=%x1e%H",
    "--raw",
    "-z",
    "--no-abbrev",
    "--no-renames",
    "--root",
    "--no-show-signature",
    "--topo-order",
    "-n",
    String(maxCommits),
    validateOid(headOid),
    "--",
  ];
}

export function statusArgs(includeUntracked: boolean): string[] {
  return [
    "status",
    "--porcelain=v1",
    "-z",
    `--untracked-files=${includeUntracked ? "all" : "no"}`,
  ];
}

/** Stage 2 porcelain command: rename detection disabled, submodules visible. */
export function porcelainStatusArgs(includeUntracked: boolean): string[] {
  return [
    "status",
    "--porcelain=v1",
    "-z",
    `--untracked-files=${includeUntracked ? "all" : "no"}`,
    "--no-renames",
    "--ignore-submodules=none",
  ];
}

function diffThreshold(flag: string, value: number): string {
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new ChangeImpactError("E_USAGE", "Invalid diff rename/copy threshold.");
  }
  return `-${flag}${String(value)}%`;
}

function rawDiffHeadArgs(config: GitConfig): string[] {
  const args = [
    "-c",
    "diff.renameLimit=1000",
    "diff",
    "--raw",
    "-z",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-abbrev",
    "--ignore-submodules=none",
    diffThreshold("M", config.renameThreshold),
  ];
  if (config.detectCopies) {
    args.push(diffThreshold("C", config.copyThreshold));
  }
  return args;
}

/** Direct commit-to-commit raw diff; caller supplies the effective base OID. */
export function rawDiffCommitArgs(baseOid: string, headOid: string, config: GitConfig): string[] {
  return [
    ...rawDiffHeadArgs(config),
    validateOid(baseOid),
    validateOid(headOid),
    "--",
  ];
}

/** Direct pinned-commit-to-working-tree raw diff. */
export function rawDiffWorktreeArgs(pinnedHeadOid: string, config: GitConfig): string[] {
  return [...rawDiffHeadArgs(config), validateOid(pinnedHeadOid), "--"];
}

/** Stage 2 merge-base retrieval with all best merge bases. */
export function mergeBaseAllArgs(baseOid: string, headOid: string): string[] {
  return ["merge-base", "--all", validateOid(baseOid), validateOid(headOid)];
}

export function forEachRefArgs(): string[] {
  return ["for-each-ref", "--format=%(objectname)%00%(refname)"];
}

export function forEachRefNameArgs(): string[] {
  return ["for-each-ref", "--format=%(refname)"];
}

export function versionArgs(): string[] {
  return ["version"];
}

/** ADR-030 §6 executable probe shape. */
export function versionBuildOptionsArgs(): string[] {
  return ["version", "--build-options"];
}

/**
 * ADR-030 §4 diff-pairs invocation (Stage 3 patch retrieval; the feed client
 * lands in T5). The `-c core.quotePath=true` pair is subcommand-layer config,
 * exactly as pinned in §4; global neutralization is prepended by the runner.
 */
const DIFF_PAIRS_ARGS = [
  "-c",
  "core.quotePath=true",
  "diff-pairs",
  "-z",
  "--unified=0",
  "--diff-algorithm=myers",
  "--inter-hunk-context=0",
  "--no-indent-heuristic",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
] as const;

export function diffPairsArgs(): string[] {
  return [...DIFF_PAIRS_ARGS];
}

const RAW_DIFF_PREFIX = [
  "-c",
  "diff.renameLimit=1000",
  "diff",
  "--raw",
  "-z",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-abbrev",
  "--ignore-submodules=none",
] as const;

function isThreshold(token: string | undefined, flag: "M" | "C"): boolean {
  if (token === undefined || !token.startsWith(`-${flag}`) || !token.endsWith("%")) return false;
  const digits = token.slice(2, -1);
  if (!/^[0-9]{1,3}$/u.test(digits)) return false;
  const value = Number(digits);
  return value >= 1 && value <= 100;
}

/** Exact-shape validation for the two approved raw diff invocations. */
function isRawDiffArgs(args: readonly string[]): boolean {
  if (!RAW_DIFF_PREFIX.every((part, index) => args[index] === part)) return false;
  let cursor = RAW_DIFF_PREFIX.length;
  if (!isThreshold(args[cursor], "M")) return false;
  cursor += 1;
  if (isThreshold(args[cursor], "C")) cursor += 1;
  const remainder = args.length - cursor;
  if (remainder !== 2 && remainder !== 3) return false;
  if (args[args.length - 1] !== "--") return false;
  try {
    for (let index = cursor; index < args.length - 1; index += 1) {
      validateOid(args[index] as string);
    }
  } catch {
    return false;
  }
  return true;
}

function assertAllowedArgs(args: readonly string[]): void {
  const command = args[0];
  const exact = (...expected: string[]): boolean =>
    expected.length === args.length && expected.every((part, index) => args[index] === part);

  if (command === "version" && exact("version")) return;
  if (command === "version" && exact("version", "--build-options")) return;
  if (command === "cat-file" && exact("cat-file", "--batch-check")) return;
  if (command === "cat-file" && exact("cat-file", "--batch")) return;
  if (command === "rev-parse" && exact("rev-parse", "--is-shallow-repository")) return;
  if (
    command === "log" &&
    args.length === 13 &&
    args[1] === "--format=%x1e%H" &&
    args[2] === "--raw" &&
    args[3] === "-z" &&
    args[4] === "--no-abbrev" &&
    args[5] === "--no-renames" &&
    args[6] === "--root" &&
    args[7] === "--no-show-signature" &&
    args[8] === "--topo-order" &&
    args[9] === "-n" &&
    /^[0-9]{1,4}$/u.test(args[10] as string) &&
    /^[0-9a-f]{40}$/u.test(args[11] as string) &&
    args[12] === "--"
  ) {
    return;
  }
  if (command === "hash-object" && args.length === 3 && args[1] === "--") {
    // Pathspec validation happens here (fail-closed): unsafe paths are
    // simply not an allowed shape, matching the allowlist's E_USAGE contract.
    try {
      validatePathspec(args[2] as string, 8192);
      return;
    } catch {
      // fall through to E_USAGE below
    }
  }
  if (exact(...DIFF_PAIRS_ARGS)) return;
  if (command === "rev-parse") {
  if (exact("rev-parse", "--show-object-format")) return;
  if (
      args.length === 4 && args[1] === "--verify" && args[2] === "--end-of-options"
    ) {
      const target = args[3] as string;
      if (target.endsWith("^{commit}")) {
        validateRef(target.slice(0, -"^{commit}".length));
        return;
      }
      if (target.endsWith("^{tree}")) {
        validateOid(target.slice(0, -"^{tree}".length));
        return;
      }
      if (target.endsWith("^")) {
        validateOid(target.slice(0, -1));
        return;
      }
    }
  }
  if (command === "ls-tree" && args.length === 5 && exact("ls-tree", "-r", "-z", "--long", args[4] as string)) {
    validateOid(args[4] as string);
    return;
  }
  if (
    command === "cat-file" && args.length === 3 &&
    ["blob", "-t", "-s"].includes(args[1] as string)
  ) {
    validateOid(args[2] as string);
    return;
  }
  if (
    command === "status" && args.length === 4 && args[1] === "--porcelain=v1" &&
    args[2] === "-z" && ["--untracked-files=all", "--untracked-files=no"].includes(args[3] as string)
  ) return;
  if (
    command === "status" && args.length === 6 && args[1] === "--porcelain=v1" &&
    args[2] === "-z" && ["--untracked-files=all", "--untracked-files=no"].includes(args[3] as string) &&
    args[4] === "--no-renames" && args[5] === "--ignore-submodules=none"
  ) return;
  if (
    command === "merge-base" && args.length === 4 && args[1] === "--all"
  ) {
    validateOid(args[2] as string);
    validateOid(args[3] as string);
    return;
  }
  if (isRawDiffArgs(args)) return;
  if (exact("for-each-ref", "--format=%(objectname)%00%(refname)")) return;
  if (exact("for-each-ref", "--format=%(refname)")) return;

  throw new ChangeImpactError(
    "E_USAGE",
    `Git subcommand or argument shape is not allowlisted: ${String(command ?? "<empty>")}.`,
  );
}

export interface GitRunResult {
  stdout: Buffer;
  stderr: Buffer;
  text: string;
  /** Exit code. Always 0 for `run()`; may be 1 for the internal merge-base path. */
  exitCode: number;
}

export type SpawnImpl = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface GitRunnerOptions {
  gitConfig?: GitConfigInput;
  gitExecutable?: string;
  gitDir?: string;
  spawnImpl?: SpawnImpl;
  /**
   * Called only when a temporary sandbox directory cannot be removed. The
   * message is sanitized and never contains paths, arguments or credentials.
   */
  onSandboxCleanupError?: (message: string) => void;
}

interface ConfigSection {
  kind: string;
  name?: string;
}

/**
 * Read repository config as inert text and neutralize every key that could
 * cause Git to execute a program. Command-line `-c key=` overrides win over
 * repository config, so the untrusted value is never used.
 */
export async function gitConfigNeutralizationArgs(
  gitDir: string,
): Promise<string[]> {
  const overrides = new Set<string>();
  const visited = new Set<string>();

  async function readConfig(configPath: string, depth: number): Promise<void> {
    if (depth > 3 || visited.has(configPath)) {
      return;
    }
    visited.add(configPath);
    let text: string;
    try {
      const stat = await fs.lstat(configPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new ChangeImpactError(
          "E_GIT_UNSUPPORTED",
          "Git config metadata must be a regular file.",
        );
      }
      text = await fs.readFile(configPath, "utf8");
    } catch (error) {
      if (error instanceof ChangeImpactError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw new ChangeImpactError("E_REPO_INVALID", "Unable to read Git config metadata.");
    }

    let section: ConfigSection | undefined;
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#") || line.startsWith(";")) {
        continue;
      }
      const sectionMatch = /^\[([^\]]+)\]\s*(?:[#;].*)?$/u.exec(line);
      if (sectionMatch !== null) {
        const header = sectionMatch[1] as string;
        const named = /^([A-Za-z][A-Za-z0-9]*)\s+"([^"]+)"$/u.exec(header);
        if (/^(?:filter|diff)\s+/iu.test(header) && named === null) {
          throw new ChangeImpactError(
            "E_GIT_UNSUPPORTED",
            "Unrecognized executable Git config subsection.",
          );
        }
        section =
          named === null
            ? { kind: header.toLowerCase() }
            : { kind: (named[1] as string).toLowerCase(), name: named[2] as string };
        if (section.kind === "include" || section.kind.startsWith("includeif")) {
          throw new ChangeImpactError(
            "E_GIT_UNSUPPORTED",
            "Git config includes are not supported by the hardened runner.",
          );
        }
        if (
          (section.kind === "filter" || section.kind === "diff") &&
          section.name !== undefined &&
          !/^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/u.test(section.name)
        ) {
          throw new ChangeImpactError(
            "E_GIT_UNSUPPORTED",
            "Git config driver names contain unsupported characters.",
          );
        }
        continue;
      }
      if (section === undefined) {
        continue;
      }
      const keyMatch = /^([A-Za-z][A-Za-z0-9]*)\s*=/u.exec(line);
      if (keyMatch === null) {
        continue;
      }
      const key = (keyMatch[1] as string).toLowerCase();

      const valueMatch = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/u.exec(line);
      const value =
        valueMatch === null
          ? ""
          : (valueMatch[2] as string).trim().replace(/^"|"$/gu, "").toLowerCase();
      if (section.kind === "core" && key === "worktree") {
        throw new ChangeImpactError(
          "E_GIT_UNSUPPORTED",
          "Repositories that redirect the working tree via core.worktree are unsupported.",
        );
      }
      if (section.kind === "core" && key === "bare" && value === "true") {
        throw new ChangeImpactError(
          "E_GIT_UNSUPPORTED",
          "Bare repositories are unsupported.",
        );
      }
      if (section.kind === "diff" && section.name === undefined && key === "external") {
        overrides.add("diff.external");
      }
      if (section.name !== undefined) {
        const name = section.name;
        if (
          section.kind === "filter" &&
          (key === "clean" || key === "smudge" || key === "process")
        ) {
          overrides.add(`filter.${name}.${key}`);
        }
        if (
          section.kind === "diff" &&
          (key === "command" || key === "textconv")
        ) {
          overrides.add(`diff.${name}.${key}`);
        }
      }
    }
  }

  await readConfig(path.join(gitDir, "config"), 0);
  await readConfig(path.join(gitDir, "config.worktree"), 0);
  return [...overrides].sort().flatMap((key) => ["-c", `${key}=`]);
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(command, args, options);
}

function sanitizeErrorText(value: string, root: string): string {
  return value
    .replaceAll(root, ".")
    .replaceAll(os.tmpdir(), "<tmp>")
    .replace(/[\p{Cc}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 500);
}

/** Grace period between a graceful group signal and the forced kill. */
const TERMINATION_GRACE_MS = 250;
/** Upper bound on waiting for the Windows tree-kill helper. */
const TASKKILL_TIMEOUT_MS = 3_000;
/**
 * How long the runner waits after cancellation before settling the invocation
 * even if the child never emits `close` (for example when an escaped descendant
 * holds stdout/stderr open). Mirrors the settlement grace used by the Git
 * executable verification path (assertGitExecutable). Settlement is bounded;
 * it does not prove that every descendant process was terminated.
 */
const FORCE_SETTLEMENT_GRACE_MS = TERMINATION_GRACE_MS + TASKKILL_TIMEOUT_MS + 250;

function isProcessGroupAlive(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    // EPERM means the group exists but is owned by someone else; ESRCH means gone.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function windowsTaskkillPath(): string {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(root, "System32", "taskkill.exe");
}

/**
 * Terminate the entire process tree for one invocation.
 *
 * - POSIX: the child is spawned `detached`, so its PID is also its process
 *   group ID. The group receives SIGTERM, then SIGKILL after a short grace
 *   period if any member is still alive. Only the group we created is
 *   signalled; if the group is already gone the signal targets nothing.
 * - Windows: console processes do not act on graceful console signals, so the
 *   direct child is signalled and the tree is then force-killed with
 *   `taskkill /T /F`, bounded by its own timeout. `taskkill` is invoked with an
 *   argument array and `shell: false`.
 *
 * Cancellation is idempotent and never throws.
 */
function terminateProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    return;
  }

  if (process.platform === "win32") {
    try {
      child.kill();
    } catch {
      // Already gone; taskkill will still reap descendants.
    }
    try {
      const killer = defaultSpawn(windowsTaskkillPath(), ["/PID", String(pid), "/T", "/F"], {
        cwd: os.tmpdir(),
        env: sanitizeGitEnv(os.tmpdir()),
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // Ignore.
        }
      }, TASKKILL_TIMEOUT_MS);
      killer.once("close", () => clearTimeout(timer));
      killer.once("error", () => clearTimeout(timer));
    } catch {
      // Best effort: the direct child was already signalled.
    }
    return;
  }

  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
    }
  };

  signalGroup("SIGTERM");
  const forced = setTimeout(() => {
    if (isProcessGroupAlive(pid)) {
      signalGroup("SIGKILL");
    }
  }, TERMINATION_GRACE_MS);
  // Never keep the event loop alive solely for the forced-kill timer.
  forced.unref?.();
}

/**
 * Establish that an executable really is Git, without trusting its filename or
 * extension and without any shell. `git version` is invoked through the same
 * spawn seam used for every other process, with sanitized environment, so the
 * check is injectable in tests and cannot be bypassed by renaming a binary.
 */
/** Parsed `git version --build-options` facts (ADR-030 §6). */
export interface GitBuildInfo {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly sizeofLong: number;
  readonly sizeofSizeT: number;
}

const GIT_VERSION_LINE = /^git version (\d+)\.(\d+)\.(\d+)(?:\..*)?$/u;
const SIZEOF_LONG_LINE = /^sizeof-long: (\d+)$/u;
const SIZEOF_SIZE_T_LINE = /^sizeof-size_t: (\d+)$/u;

function compareVersionTuple(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    const delta = (actual[index] as number) - (minimum[index] as number);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * Strictly parse `git version --build-options` stdout and enforce the
 * ADR-030 §2 platform floors. Every deviation — missing, duplicate or
 * malformed fields, unsupported ABI combination, below-floor version,
 * unsupported platform — fails closed with `E_GIT_UNSUPPORTED`.
 */
export function parseGitBuildOptions(
  stdout: string,
  platform: NodeJS.Platform = process.platform,
): GitBuildInfo {
  const unsupported = (message: string): ChangeImpactError =>
    new ChangeImpactError("E_GIT_UNSUPPORTED", message);
  const lines = stdout.split(/\r?\n/u);
  const versionMatch = GIT_VERSION_LINE.exec(lines[0] ?? "");
  if (versionMatch === null) {
    throw unsupported("Git probe output did not start with a Git version line.");
  }
  const parts = [versionMatch[1], versionMatch[2], versionMatch[3]].map((part) =>
    Number(part),
  );
  if (parts.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw unsupported("Git probe version components are malformed.");
  }
  const [major, minor, patch] = parts as [number, number, number];

  let sizeofLong: number | undefined;
  let sizeofSizeT: number | undefined;
  for (const line of lines.slice(1)) {
    if (line.startsWith("sizeof-long:")) {
      if (sizeofLong !== undefined) {
        throw unsupported("Git probe contains duplicate sizeof-long fields.");
      }
      const match = SIZEOF_LONG_LINE.exec(line);
      if (match === null) {
        throw unsupported("Git probe sizeof-long field is malformed.");
      }
      sizeofLong = Number(match[1]);
    } else if (line.startsWith("sizeof-size_t:")) {
      if (sizeofSizeT !== undefined) {
        throw unsupported("Git probe contains duplicate sizeof-size_t fields.");
      }
      const match = SIZEOF_SIZE_T_LINE.exec(line);
      if (match === null) {
        throw unsupported("Git probe sizeof-size_t field is malformed.");
      }
      sizeofSizeT = Number(match[1]);
    }
  }
  if (sizeofLong === undefined || sizeofSizeT === undefined) {
    throw unsupported("Git probe is missing required ABI fields.");
  }
  if (!Number.isSafeInteger(sizeofLong) || !Number.isSafeInteger(sizeofSizeT)) {
    throw unsupported("Git probe ABI values are malformed.");
  }

  const version: readonly [number, number, number] = [major, minor, patch];
  if (platform === "win32") {
    if (compareVersionTuple(version, [2, 55, 0]) < 0) {
      throw unsupported("Windows Git version is below the ADR-030 floor (2.55.0).");
    }
    if (sizeofSizeT !== 8 || (sizeofLong !== 4 && sizeofLong !== 8)) {
      throw unsupported("Windows Git ABI is unsupported (requires sizeof-size_t 8 and sizeof-long 4 or 8).");
    }
  } else if (platform === "linux") {
    if (compareVersionTuple(version, [2, 50, 0]) < 0) {
      throw unsupported("Linux Git version is below the ADR-030 floor (2.50.0).");
    }
    if (sizeofSizeT !== 8 || sizeofLong !== 8) {
      throw unsupported("Linux Git ABI is unsupported (requires sizeof-long 8 and sizeof-size_t 8).");
    }
  } else {
    throw unsupported(`Platform ${platform} is unsupported for Stage 3.`);
  }

  return {
    version: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    sizeofLong,
    sizeofSizeT,
  };
}

/**
 * Probe-verdict cache (ADR-030 §6): keyed by canonical executable path and
 * the SHA-256 of the exact probe stdout, so a changed binary or changed
 * probe output can never inherit a stale compatibility verdict.
 */
const gitBuildInfoCache = new Map<string, GitBuildInfo>();

function gitBuildInfoCacheKey(executable: string, rawStdout: Buffer): string {
  let canonical = executable;
  try {
    canonical = realpathSync(executable);
  } catch {
    // Direct API callers may pass a non-canonical spelling (e.g. test
    // doubles); the GitRunner path is canonicalized at resolution time.
  }
  const digest = createHash("sha256").update(rawStdout).digest("hex");
  return `${canonical}\n${digest}`;
}

export async function assertGitExecutable(
  executable: string,
  spawnImpl: SpawnImpl = defaultSpawn,
  timeoutMs = 10_000,
  platform: NodeJS.Platform = process.platform,
): Promise<GitBuildInfo> {
  let child: ChildProcess;
  try {
    child = spawnImpl(executable, ["version", "--build-options"], {
      cwd: os.tmpdir(),
      env: sanitizeGitEnv(path.join(os.tmpdir(), "changeimpact-git-verify")),
      shell: false,
      windowsHide: true,
      // POSIX needs a dedicated process group so the timeout can kill the tree.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    // Mirror run(): a synchronous spawn failure is a typed contract error.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ChangeImpactError(
        "E_GIT_NOT_FOUND",
        "Git executable could not be started.",
      );
    }
    throw new ChangeImpactError(
      "E_GIT",
      `Git executable verification failed: ${sanitizeErrorText(errorMessage(error), "")}`,
    );
  }

  const stdoutChunks: Buffer[] = [];
  let totalBytes = 0;
  let timedOut = false;
  let outputExceeded = false;
  let settled = false;
  let forceTimer: NodeJS.Timeout | undefined;

  const timer = setTimeout(() => {
    if (settled) return;
    timedOut = true;
    terminateAndSettleLater(
      new ChangeImpactError("E_GIT_TIMEOUT", "Git executable verification timed out."),
    );
  }, timeoutMs);

  const finish = (
    error: ChangeImpactError | undefined,
    resolve: (info: GitBuildInfo) => void,
    reject: (error: ChangeImpactError) => void,
    info?: GitBuildInfo,
  ): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (forceTimer !== undefined) {
      clearTimeout(forceTimer);
    }
    child.stdout?.removeAllListeners();
    child.stderr?.removeAllListeners();
    child.removeAllListeners("error");
    child.removeAllListeners("close");
    if (error !== undefined) {
      reject(error);
    } else {
      resolve(info as GitBuildInfo);
    }
  };

  // Assigned once the promise below is constructed; kept reachable so the
  // force-settle timer can reject the promise without waiting for `close`.
  let finishRef: (error: ChangeImpactError) => void = () => undefined;

  const armForceSettle = (error: ChangeImpactError): void => {
    if (forceTimer !== undefined) return;
    forceTimer = setTimeout(() => {
      finishRef(error);
    }, TERMINATION_GRACE_MS + TASKKILL_TIMEOUT_MS + 250);
  };

  const terminateAndSettleLater = (error: ChangeImpactError): void => {
    terminateProcessTree(child);
    armForceSettle(error);
  };

  const append = (stream: "stdout" | "stderr"): ((chunk: Buffer | string) => void) => (chunk) => {
    if (settled || outputExceeded) {
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > 4_096) {
      outputExceeded = true;
      terminateAndSettleLater(
        new ChangeImpactError("E_LIMIT_EXCEEDED", "Git verification output exceeded 4096 bytes."),
      );
      return;
    }
    if (stream === "stdout") {
      stdoutChunks.push(buffer);
    }
  };
  child.stdout?.on("data", append("stdout"));
  child.stderr?.on("data", append("stderr"));

  return await new Promise<GitBuildInfo>((resolve, reject) => {
    finishRef = (error: ChangeImpactError): void => finish(error, resolve, reject);
    child.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        finish(new ChangeImpactError("E_GIT_NOT_FOUND", "Git executable could not be started."), resolve, reject);
        return;
      }
      finish(new ChangeImpactError(
        "E_GIT",
        `Git executable verification failed: ${sanitizeErrorText(errorMessage(error), "")}`,
      ), resolve, reject);
    });
    child.once("close", (code) => {
      if (outputExceeded) {
        finish(new ChangeImpactError("E_LIMIT_EXCEEDED", "Git verification output exceeded 4096 bytes."), resolve, reject);
        return;
      }
      if (timedOut) {
        finish(new ChangeImpactError("E_GIT_TIMEOUT", "Git executable verification timed out."), resolve, reject);
        return;
      }
      if (code !== 0) {
        finish(new ChangeImpactError("E_GIT_UNSUPPORTED", "Executable did not report Git build options."), resolve, reject);
        return;
      }
      const rawStdout = Buffer.concat(stdoutChunks);
      const cacheKey = gitBuildInfoCacheKey(executable, rawStdout);
      const cached = gitBuildInfoCache.get(cacheKey);
      if (cached !== undefined) {
        finish(undefined, resolve, reject, cached);
        return;
      }
      let info: GitBuildInfo;
      try {
        info = parseGitBuildOptions(rawStdout.toString("utf8"), platform);
      } catch (error) {
        finish(
          error instanceof ChangeImpactError
            ? error
            : new ChangeImpactError("E_GIT_UNSUPPORTED", "Git probe output was malformed."),
          resolve,
          reject,
        );
        return;
      }
      Object.freeze(info);
      gitBuildInfoCache.set(cacheKey, info);
      finish(undefined, resolve, reject, info);
    });
  });
}

/**
 * Low-level Git process boundary. This class intentionally does **not**
 * validate repository-level policy: object format, repository discovery and
 * reference semantics belong to `GitRepository.open()`. Use `GitRepository`
 * for any operation that depends on which repository is being read.
 */
export class GitRunner {
  readonly root: string;
  readonly config: GitConfig;
  readonly executable: string;
  readonly gitDir: string;

  readonly #spawn: SpawnImpl;
  readonly #onSandboxCleanupError: ((message: string) => void) | undefined;
  #configArgs: string[] | undefined;
  #executableVerified = false;

  constructor(root: string, options: GitRunnerOptions = {}) {
    this.root = path.resolve(root);
    this.config = resolveGitConfig(options.gitConfig ?? {});
    this.executable = resolveGitExecutable(options.gitExecutable);
    this.gitDir = path.resolve(options.gitDir ?? path.join(this.root, ".git"));
    this.#spawn = options.spawnImpl ?? defaultSpawn;
    this.#onSandboxCleanupError = options.onSandboxCleanupError;
  }

  async prepare(): Promise<void> {
    try {
      const stat = await fs.stat(this.root);
      if (!stat.isDirectory()) {
        throw new ChangeImpactError(
          "E_REPO_NOT_FOUND",
          "Repository root is not a directory.",
        );
      }
    } catch (error) {
      if (error instanceof ChangeImpactError) {
        throw error;
      }
      throw new ChangeImpactError(
        "E_REPO_NOT_FOUND",
        "Repository root does not exist.",
      );
    }
    if (!this.#executableVerified) {
      await assertGitExecutable(this.executable, this.#spawn);
      this.#executableVerified = true;
    }
    this.#configArgs ??= await gitConfigNeutralizationArgs(this.gitDir);
  }

  async #removeSandbox(sandbox: string): Promise<void> {
    let failureCode: string;
    try {
      await fs.rm(sandbox, { recursive: true, force: true });
      return;
    } catch (error) {
      failureCode = (error as NodeJS.ErrnoException).code ?? "unknown";
    }
    // Cleanup is best-effort: it must never replace the operation's result.
    // A consumer callback is also untrusted for this purpose, so its own throw
    // is swallowed rather than allowed to mask the in-flight outcome.
    try {
      this.#onSandboxCleanupError?.(
        `temporary Git sandbox directory could not be removed (${failureCode})`,
      );
    } catch {
      // Intentionally ignored: cleanup reporting must not change the result.
    }
  }

  async run(args: readonly string[], capBytes?: number): Promise<GitRunResult> {
    return this.#runAllowed(args, capBytes, [0]);
  }

  /**
   * Internal allowed-exit path used only by merge-base retrieval. The argv must
   * be exactly the `merge-base --all` shape and only exit codes 0 and 1 are
   * accepted; this is deliberately not a generic exit-code bypass.
   */
  async runWithAllowedExits(
    args: readonly string[],
    allowedExitCodes: readonly number[],
    capBytes?: number,
  ): Promise<GitRunResult> {
    if (
      args[0] !== "merge-base" || !args.includes("--all") ||
      allowedExitCodes.length === 0 ||
      !allowedExitCodes.every((code) => code === 0 || code === 1) ||
      new Set(allowedExitCodes).size !== allowedExitCodes.length
    ) {
      throw new ChangeImpactError("E_USAGE", "Allowed exits are restricted to merge-base --all.");
    }
    return this.#runAllowed(args, capBytes, allowedExitCodes);
  }

  /**
   * Streaming entry point (ADR-030 §7): feeds `input` to the child's stdin
   * in bounded chunks concurrently with stdout/stderr draining, reusing the
   * same settlement core. Success requires finished stdin and an allowed
   * exit code; incomplete input, EPIPE and iterator failures fail with
   * `E_GIT` unless a higher-precedence overflow/timeout already fired.
   */
  async runWithStdin(
    args: readonly string[],
    input: AsyncIterable<Uint8Array>,
    capBytes?: number,
  ): Promise<GitRunResult> {
    return this.#runAllowed(args, capBytes, [0], input);
  }

  async #runAllowed(
    args: readonly string[],
    capBytes: number | undefined,
    allowedExitCodes: readonly number[],
    input?: AsyncIterable<Uint8Array>,
  ): Promise<GitRunResult> {
    if (args.length === 0 || typeof args[0] !== "string") {
      throw new ChangeImpactError("E_USAGE", "Git argv must not be empty.");
    }
    assertAllowedArgs(args);
    await this.prepare();

    const requestedCap = capBytes ?? this.config.maxOutputBytes;
    if (!Number.isSafeInteger(requestedCap) || requestedCap < 1) {
      throw new ChangeImpactError("E_USAGE", "Git output cap must be a positive safe integer.");
    }
    const cap = Math.min(requestedCap, this.config.maxOutputBytes);
    const argv = [...buildGlobalArgs(), ...(this.#configArgs ?? []), ...args];
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "changeimpact-git-sandbox-"));
    try {
      try {
        await fs.chmod(sandbox, 0o700);
      } catch {
        // Windows ACLs are inherited from the temp parent; POSIX gets mode 0700.
      }
      return await this.#runInSandbox(sandbox, argv, cap, args[0], allowedExitCodes, (error) => {
        // A spawn failure maps to a typed error; the sandbox is still removed
        // by the finally block below.
        if (error instanceof ChangeImpactError) {
          throw error;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          throw new ChangeImpactError(
            "E_GIT_NOT_FOUND",
            "Git executable could not be started.",
          );
        }
        throw new ChangeImpactError(
          "E_GIT",
          `Git command failed: ${sanitizeErrorText(errorMessage(error), this.root)}`,
        );
      }, input);
    } finally {
      await this.#removeSandbox(sandbox);
    }
  }

  async #runInSandbox(
    sandbox: string,
    argv: readonly string[],
    cap: number,
    subcommand: string,
    allowedExitCodes: readonly number[],
    mapSpawnError: (error: unknown) => never,
    input?: AsyncIterable<Uint8Array>,
  ): Promise<GitRunResult> {
    let child: ChildProcess;
    try {
      child = this.#spawn(this.executable, argv, {
        cwd: this.root,
        env: sanitizeGitEnv(sandbox),
        shell: false,
        windowsHide: true,
        // On POSIX this puts the child in its own process group so cancellation
        // can signal the whole tree. Windows uses taskkill /T instead.
        detached: process.platform !== "win32",
        stdio: input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      // A synchronous spawn failure still leaves the sandbox to be removed by
      // the caller's finally block.
      return mapSpawnError(error);
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let exceeded = false;
    let timedOut = false;
    let finished = false;
    let cancelled = false;
    let forceSettleTimer: NodeJS.Timeout | undefined;
    // Streaming state (ADR-030 §7): the writer races every async step
    // against this signal so cancellation always releases it promptly.
    let inputError: unknown;
    let inputFinished = false;
    let notifyInputCancel: () => void = () => undefined;
    const inputCancelSignal = new Promise<void>((resolve) => {
      notifyInputCancel = resolve;
    });

    // Overflow wins over timeout when both are observed. Evaluated at the
    // moment of settlement so a later overflow still wins over an earlier timeout.
    const cancellationError = (): ChangeImpactError =>
      exceeded
        ? new ChangeImpactError(
            "E_LIMIT_EXCEEDED",
            `Git output exceeded the configured cap of ${cap} bytes.`,
          )
        : new ChangeImpactError(
            "E_GIT_TIMEOUT",
            `Git command exceeded the ${this.config.commandTimeoutMs} ms timeout.`,
          );

    // Assigned once the settlement promise below is constructed; kept reachable so
    // the force-settle timer can settle the promise without waiting for `close`.
    let settleRef: (
      outcome: { code: number | null; signal: string | null } | ChangeImpactError,
    ) => void = () => undefined;

    const clearForceSettle = (): void => {
      if (forceSettleTimer !== undefined) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = undefined;
      }
    };

    const cancel = (): void => {
      if (cancelled || finished) {
        return;
      }
      cancelled = true;
      notifyInputCancel();
      try {
        child.stdin?.destroy();
      } catch {
        // Already settled; stdin teardown must never mask the outcome.
      }
      if (forceSettleTimer === undefined) {
        // Referenced on purpose: settlement must happen even if the child never
        // emits `close` because an escaped descendant holds the output pipes open.
        forceSettleTimer = setTimeout(() => {
          settleRef(cancellationError());
        }, FORCE_SETTLEMENT_GRACE_MS);
      }
      terminateProcessTree(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      cancel();
    }, this.config.commandTimeoutMs);

    const consume = (chunk: Buffer | string, stream: "stdout" | "stderr"): void => {
      if (exceeded || finished) {
        return;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > cap) {
        exceeded = true;
        cancel();
        return;
      }
      if (stream === "stdout") {
        stdoutChunks.push(buffer);
      } else {
        stderrChunks.push(buffer);
      }
    };

    stdoutChunks.length = 0;
    child.stdout?.on("data", (chunk: Buffer | string) => consume(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer | string) => consume(chunk, "stderr"));

    // Bounded stdin writer (ADR-030 §7): runs concurrently with output
    // draining, subarray-slices oversized chunks to at most 64 KiB, awaits
    // drain under backpressure, and races every step against cancellation
    // so it can never hang or detach. It never rejects: failures land in
    // `inputError` and are mapped at settlement by precedence below.
    const writerDone =
      input === undefined
        ? undefined
        : (async (): Promise<void> => {
            const stdin = child.stdin;
            if (stdin === null || stdin === undefined) {
              inputError = new Error("child stdin is unavailable");
              return;
            }
            stdin.on("error", (error: unknown) => {
              inputError ??= error;
            });
            const iterator = input[Symbol.asyncIterator]();
            const cancelledToken: unique symbol = Symbol("stdin-cancelled");
            const writeChunk = (slice: Uint8Array): Promise<void> =>
              new Promise<void>((resolveWrite, rejectWrite) => {
                let settledWrite = false;
                const cleanup = (): void => {
                  stdin.off("drain", onDrain);
                  stdin.off("error", onError);
                  stdin.off("close", onClose);
                };
                const succeed = (): void => {
                  if (settledWrite) return;
                  settledWrite = true;
                  cleanup();
                  resolveWrite();
                };
                const fail = (error: unknown): void => {
                  if (settledWrite) return;
                  settledWrite = true;
                  cleanup();
                  rejectWrite(error);
                };
                const onDrain = (): void => succeed();
                const onError = (error: unknown): void => fail(error);
                const onClose = (): void =>
                  fail(
                    Object.assign(new Error("stdin closed before drain completed"), {
                      code: "EPIPE",
                    }),
                  );
                stdin.once("error", onError);
                stdin.once("close", onClose);
                let needsDrain = false;
                try {
                  needsDrain = !stdin.write(slice, (error) => {
                    if (error) fail(error);
                    else if (!needsDrain) succeed();
                  });
                } catch (error) {
                  fail(error);
                  return;
                }
                if (needsDrain) stdin.once("drain", onDrain);
              });
            try {
              for (;;) {
                if (cancelled || finished) break;
                const nextPromise = iterator.next();
                nextPromise.catch(() => undefined);
                const step = await Promise.race([
                  nextPromise,
                  inputCancelSignal.then(() => cancelledToken),
                ]);
                if (step === cancelledToken || cancelled || finished) break;
                const result = step as IteratorResult<Uint8Array>;
                if (result.done) {
                  inputFinished = true;
                  break;
                }
                const chunk: unknown = result.value;
                if (!(chunk instanceof Uint8Array)) {
                  throw new TypeError("stdin chunks must be Uint8Array");
                }
                let offset = 0;
                while (offset < chunk.length) {
                  if (cancelled || finished) break;
                  const slice = chunk.subarray(
                    offset,
                    Math.min(offset + 65536, chunk.length),
                  );
                  await writeChunk(slice);
                  offset += slice.length;
                }
                if (cancelled || finished) break;
              }
              if (inputFinished && !cancelled && !finished) {
                stdin.end();
              }
            } catch (error) {
              inputError ??= error;
            } finally {
              if (inputError !== undefined || cancelled || finished) {
                try {
                  stdin.destroy();
                } catch {
                  // Outcome already decided; teardown must not mask it.
                }
              }
              try {
                const returned = iterator.return?.();
                returned?.catch(() => undefined);
              } catch {
                // Iterator already settled.
              }
            }
          })();

    try {
      const { code, signal } = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve, reject) => {
        const finish = (
          outcome: { code: number | null; signal: string | null } | ChangeImpactError,
        ): void => {
          if (finished) {
            return;
          }
          finished = true;
          notifyInputCancel();
          try {
            child.stdin?.destroy();
          } catch {
            // Already settled; stdin teardown must never mask the outcome.
          }
          clearTimeout(timer);
          clearForceSettle();
          child.stdout?.removeAllListeners();
          child.stderr?.removeAllListeners();
          child.removeAllListeners("error");
          child.removeAllListeners("close");
          // Keep late events harmless: a late 'error' must not surface as an
          // unhandled error event, and a late 'close' must not re-enter here.
          child.on("error", () => undefined);
          for (const stream of [child.stdout, child.stderr]) {
            if (stream && !stream.destroyed) {
              stream.on("error", () => undefined);
              stream.destroy();
            }
          }
          if (outcome instanceof ChangeImpactError) {
            reject(outcome);
            return;
          }
          resolve(outcome);
        };
        settleRef = finish;
        child.once("error", (error) => {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            finish(new ChangeImpactError(
              "E_GIT_NOT_FOUND",
              "Git executable could not be started.",
            ));
            return;
          }
          finish(new ChangeImpactError(
            "E_GIT",
            `Git command failed: ${sanitizeErrorText(errorMessage(error), this.root)}`,
          ));
        });
        child.once("close", (closeCode, closeSignal) => {
          finish({ code: closeCode, signal: closeSignal });
        });
      });
      finished = true;
      clearTimeout(timer);
      clearForceSettle();

      if (writerDone !== undefined) {
        try {
          child.stdin?.destroy();
        } catch {
          // Already settled; writer teardown must not mask the outcome.
        }
        await writerDone;
      }

      if (exceeded) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `Git output exceeded the configured cap of ${cap} bytes.`,
        );
      }
      if (timedOut) {
        throw new ChangeImpactError(
          "E_GIT_TIMEOUT",
          `Git command exceeded the ${this.config.commandTimeoutMs} ms timeout.`,
        );
      }
      if (input !== undefined) {
        if (inputError !== undefined) {
          throw new ChangeImpactError(
            "E_GIT",
            `Git stdin streaming failed: ${sanitizeErrorText(errorMessage(inputError), this.root)}`,
          );
        }
        if (!inputFinished) {
          throw new ChangeImpactError(
            "E_GIT",
            "Git stdin did not finish feeding the child process.",
          );
        }
      }
      if (code === null || !allowedExitCodes.includes(code)) {
        const detail = sanitizeErrorText(
          Buffer.concat(stderrChunks).toString("utf8"),
          this.root,
        );
        const label = signal === null ? `exit ${String(code)}` : `signal ${signal}`;
        throw new ChangeImpactError(
          "E_GIT",
          `Git command failed (${label})${detail === "" ? "" : `: ${detail}`}`,
          { subcommand },
        );
      }

      const stdout = Buffer.concat(stdoutChunks);
      return {
        stdout,
        stderr: Buffer.concat(stderrChunks),
        text: stdout.toString("utf8"),
        exitCode: code,
      };
    } catch (error) {
      finished = true;
      clearTimeout(timer);
      clearForceSettle();
      if (writerDone !== undefined) {
        try {
          child.stdin?.destroy();
        } catch {
          // Already settled; writer teardown must not mask the outcome.
        }
        await writerDone;
      }
      if (error instanceof ChangeImpactError) {
        throw error;
      }
      const detail = sanitizeErrorText(errorMessage(error), this.root);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new ChangeImpactError(
          "E_GIT_NOT_FOUND",
          "Git executable could not be started.",
        );
      }
      throw new ChangeImpactError("E_GIT", `Git command failed: ${detail}`);
    }
  }
}

export function requireErrorCode(error: unknown, code: ErrorCode): boolean {
  return error instanceof ChangeImpactError && error.code === code;
}
