import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ChangeImpactError,
  errorMessage,
  resolveScanConfig,
  toPosixPath,
  type AnalysisGap,
  type GapCode,
  type RawPath,
  type ScanConfigInput,
  type ScanManifest,
  type ScannedFile,
} from "@changeimpact/core";
import ignore, { type Ignore } from "ignore";
import picomatch from "picomatch";
import { classifyPath } from "./classify.js";
import {
  isHardIgnoredDirectory,
  isHardIgnoredFile,
  isPathInside,
} from "./paths.js";

export const REPO_INTEL_VERSION = "0.1.0";

class GapCollector {
  readonly #gaps: AnalysisGap[] = [];
  readonly #max: number;
  #dropped = 0;
  #scopeExcluded = 0;

  constructor(max: number) {
    this.#max = max;
  }

  add(
    code: GapCode,
    detail: string,
    filePath?: string,
    count = 1,
  ): void {
    if (this.#gaps.length >= this.#max) {
      this.#dropped += count;
      return;
    }
    if (filePath === undefined) {
      this.#gaps.push({ code, detail, count });
    } else {
      this.#gaps.push({ code, detail, count, filePath });
    }
  }

  /**
   * ADR-034 review fix: the scope-excluded row bypasses the cap (like
   * gap-limit) so reduced scope can never be silently folded away —
   * partial propagation and fail-closed gates depend on it.
   */
  addScopeExcluded(count: number): void {
    this.#scopeExcluded += count;
  }

  finish(): AnalysisGap[] {
    if (this.#dropped > 0) {
      this.#gaps.push({
        code: "gap-limit",
        detail: "Additional gaps were omitted after the gap limit was reached.",
        count: this.#dropped,
      });
    }
    if (this.#scopeExcluded > 0) {
      this.#gaps.push({
        code: "scope-excluded",
        detail:
          "Files or directories were dropped by include/exclude scope patterns; analysis scope is reduced.",
        count: this.#scopeExcluded,
      });
    }
    return this.#gaps;
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hashBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

async function readIgnoreFile(
  root: string,
  pathToFile: string,
  relativePath: string,
  maxBytes: number,
  gaps: GapCollector,
): Promise<string> {
  try {
    const stat = await fs.lstat(pathToFile);
    if (stat.isSymbolicLink()) {
      gaps.add(
        "symlink-skipped",
        "Ignore file is a symlink/reparse point and was not read.",
        relativePath,
      );
      return "";
    }
    if (!stat.isFile()) {
      return "";
    }
    const realPath = await fs.realpath(pathToFile);
    if (!isPathInside(root, realPath)) {
      gaps.add(
        "path-escape",
        "Ignore file resolves outside the repository root and was not read.",
        relativePath,
      );
      return "";
    }
    if (stat.size > maxBytes) {
      gaps.add(
        "file-too-large",
        `Ignore file exceeds the ${maxBytes}-byte read cap and was not applied.`,
        relativePath,
      );
      return "";
    }
    const content = await fs.readFile(pathToFile);
    if (content.length > maxBytes) {
      gaps.add(
        "file-too-large",
        `Ignore file grew beyond the ${maxBytes}-byte read cap and was not applied.`,
        relativePath,
      );
      return "";
    }
    return content.toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      gaps.add(
        "scan-error",
        `Ignore file could not be read: ${errorMessage(error)}`,
        relativePath,
      );
    }
    return "";
  }
}

async function loadIgnore(
  root: string,
  maxBytes: number,
  gaps: GapCollector,
): Promise<Ignore> {
  const [gitignore, changeimpactignore] = await Promise.all([
    readIgnoreFile(
      root,
      path.join(root, ".gitignore"),
      ".gitignore",
      maxBytes,
      gaps,
    ),
    readIgnoreFile(
      root,
      path.join(root, ".changeimpactignore"),
      ".changeimpactignore",
      maxBytes,
      gaps,
    ),
  ]);
  try {
    return ignore().add(`${gitignore}\n${changeimpactignore}`);
  } catch {
    gaps.add(
      "scan-error",
      "Ignore rules could not be parsed; continuing with built-in ignores only.",
    );
    return ignore();
  }
}

function isExcluded(
  matcher: (value: string) => boolean,
  relativePath: string,
): boolean {
  return matcher(relativePath) || matcher(`${relativePath}/`);
}

/**
 * Scan a repository without executing any of its code.
 *
 * The walker is deterministic (code-unit sorted), never follows symlinks, and
 * rejects any real path that escapes the canonical root. File and byte caps
 * are hard failures; per-file skips are reported as gaps.
 */
export async function scanRepository(
  rootInput: string,
  configInput: ScanConfigInput = {},
): Promise<ScanManifest> {
  const config = resolveScanConfig(configInput);
  let root: string;
  try {
    root = await fs.realpath(path.resolve(rootInput));
  } catch (error) {
    throw new ChangeImpactError(
      "E_REPO_NOT_FOUND",
      `Repository path is not accessible: ${errorMessage(error)}`,
    );
  }

  const rootStat = await fs.stat(root).catch(() => undefined);
  if (rootStat === undefined || !rootStat.isDirectory()) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Repository path must be a directory.",
    );
  }

  const gaps = new GapCollector(config.maxGaps);
  const ignoreRules = await loadIgnore(
    root,
    Math.min(config.maxFileBytes, 1 * 1024 * 1024),
    gaps,
  );
  const excludeMatcher =
    config.exclude.length === 0
      ? () => false
      : picomatch(config.exclude, { dot: true });
  // Phase 7 (ADR-034 R-C): include restricts scannable files; every drop
  // by include/exclude scope patterns is counted into one scope-excluded
  // gap so reduced scope is never silent.
  const includeMatcher =
    config.include.length === 0
      ? null
      : picomatch(config.include, { dot: true });
  let scopeExcluded = 0;
  const files: ScannedFile[] = [];
  const unsupported = new Map<string, number>();
  let totalBytes = 0;
  let directoriesVisited = 0;
  let entriesVisited = 0;

  function addUnsupported(relativePath: string): void {
    const dot = relativePath.lastIndexOf(".");
    const extension = dot >= 0 ? relativePath.slice(dot) : "(none)";
    unsupported.set(extension, (unsupported.get(extension) ?? 0) + 1);
  }

  async function walk(directory: string, depth: number): Promise<void> {
    directoriesVisited += 1;
    if (directoriesVisited > config.maxDirectories) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Directory count exceeds the configured maximum of ${config.maxDirectories}.`,
        { maxDirectories: config.maxDirectories },
      );
    }
    if (depth > config.maxDepth) {
      gaps.add(
        "scan-depth-limit",
        `Directory depth exceeded the configured maximum of ${config.maxDepth}.`,
        toPosixPath(path.relative(root, directory)),
      );
      return;
    }

    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      gaps.add(
        "scan-error",
        `Directory could not be read: ${errorMessage(error)}`,
        toPosixPath(path.relative(root, directory)),
      );
      return;
    }

    entries.sort((a, b) => compareCodeUnits(a.name, b.name));

    for (const entry of entries) {
      entriesVisited += 1;
      if (entriesVisited > config.maxEntries) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `Visited entry count exceeds the configured maximum of ${config.maxEntries}.`,
          { maxEntries: config.maxEntries },
        );
      }
      const fullPath = path.join(directory, entry.name);
      const relativePath = toPosixPath(path.relative(root, fullPath));

      let stat;
      try {
        stat = await fs.lstat(fullPath);
      } catch (error) {
        gaps.add(
          "scan-error",
          `Entry could not be inspected: ${errorMessage(error)}`,
          relativePath,
        );
        continue;
      }

      if (stat.isSymbolicLink()) {
        gaps.add(
          "symlink-skipped",
          "Symlink or reparse point skipped; analysis does not follow links.",
          relativePath,
        );
        continue;
      }

      if (stat.isDirectory()) {
        if (isHardIgnoredDirectory(entry.name)) {
          continue;
        }
        if (ignoreRules.ignores(`${relativePath}/`)) {
          continue;
        }
        if (isExcluded(excludeMatcher, relativePath)) {
          scopeExcluded += 1;
          continue;
        }

        const realDirectory = await fs.realpath(fullPath).catch(() => undefined);
        if (realDirectory === undefined || !isPathInside(root, realDirectory)) {
          gaps.add(
            "path-escape",
            "Directory resolves outside the repository root and was skipped.",
            relativePath,
          );
          continue;
        }

        await walk(fullPath, depth + 1);
        continue;
      }

      if (!stat.isFile()) {
        continue;
      }

      if (isHardIgnoredFile(entry.name)) {
        continue;
      }
      if (ignoreRules.ignores(relativePath)) {
        continue;
      }
      if (isExcluded(excludeMatcher, relativePath)) {
        scopeExcluded += 1;
        continue;
      }
      if (includeMatcher !== null && !includeMatcher(relativePath)) {
        scopeExcluded += 1;
        continue;
      }

      const realFile = await fs.realpath(fullPath).catch(() => undefined);
      if (realFile === undefined || !isPathInside(root, realFile)) {
        gaps.add(
          "path-escape",
          "File resolves outside the repository root and was skipped.",
          relativePath,
        );
        continue;
      }

      const classification = classifyPath(relativePath);
      if (classification === undefined) {
        addUnsupported(relativePath);
        continue;
      }

      if (stat.size > config.maxFileBytes) {
        gaps.add(
          "file-too-large",
          `File exceeds the configured maximum of ${config.maxFileBytes} bytes.`,
          relativePath,
        );
        continue;
      }

      totalBytes += stat.size;
      if (totalBytes > config.maxTotalBytes) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `Total scan size exceeds the configured maximum of ${config.maxTotalBytes} bytes.`,
          { maxTotalBytes: config.maxTotalBytes, path: relativePath },
        );
      }

      let content: Buffer;
      try {
        content = await fs.readFile(fullPath);
      } catch (error) {
        gaps.add(
          "scan-error",
          `File could not be read: ${errorMessage(error)}`,
          relativePath,
        );
        continue;
      }

      if (content.length > config.maxFileBytes) {
        gaps.add(
          "file-too-large",
          `File exceeds the configured maximum of ${config.maxFileBytes} bytes.`,
          relativePath,
        );
        continue;
      }
      if (content.length > stat.size) {
        totalBytes += content.length - stat.size;
        if (totalBytes > config.maxTotalBytes) {
          throw new ChangeImpactError(
            "E_LIMIT_EXCEEDED",
            `Total scan size exceeds the configured maximum of ${config.maxTotalBytes} bytes.`,
            { maxTotalBytes: config.maxTotalBytes, path: relativePath },
          );
        }
      }

      if (looksBinary(content)) {
        gaps.add(
          "binary-file",
          "Binary content detected; file was not parsed.",
          relativePath,
        );
        continue;
      }

      files.push({
        path: relativePath,
        language: classification.language,
        role: classification.role,
        isTest: classification.isTest,
        size: stat.size,
        contentHash: hashBuffer(content),
        content: content.toString("utf8"),
      });

      if (files.length > config.maxFiles) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `File count exceeds the configured maximum of ${config.maxFiles}.`,
          { maxFiles: config.maxFiles, path: relativePath },
        );
      }
    }
  }

  await walk(root, 0);

  if (scopeExcluded > 0) {
    gaps.addScopeExcluded(scopeExcluded);
  }
  return finishManifest(root, files, unsupported, gaps);
}

/** Shared manifest finishing for filesystem and virtual scans (M2-6). */
function finishManifest(
  root: string,
  files: ScannedFile[],
  unsupported: ReadonlyMap<string, number>,
  gaps: GapCollector,
): ScanManifest {
  for (const [extension, count] of [...unsupported.entries()].sort((a, b) =>
    compareCodeUnits(a[0], b[0]),
  )) {
    gaps.add(
      "unsupported-file",
      `Unsupported file extension ${extension}.`,
      undefined,
      count,
    );
  }

  files.sort((a, b) => compareCodeUnits(a.path, b.path));

  const collectedGaps = gaps.finish().sort((a, b) => {
    const aPath = a.filePath ?? "";
    const bPath = b.filePath ?? "";
    return (
      compareCodeUnits(a.code, b.code) ||
      compareCodeUnits(aPath, bPath) ||
      compareCodeUnits(a.detail, b.detail)
    );
  });

  return {
    root,
    files,
    gaps: collectedGaps,
    scannerVersion: REPO_INTEL_VERSION,
  };
}

export interface VirtualFileInput {
  /** Canonical ADR-027 identity (constructed via git-intel rawPathFromBytes upstream). */
  readonly rawPath: RawPath;
  readonly content: Uint8Array;
  /**
   * Optional declared byte size for oversize sentinels (M2-6 engine
   * integration): callers that must not materialize an oversize blob pass
   * short/empty `content` with `declaredSize` above the scan cap; the
   * scanner then reports `file-too-large` without ever holding the bytes.
   * A declared size that differs from `content.length` while staying at or
   * below the cap is rejected (`E_USAGE`) as ambiguous.
   */
  readonly declaredSize?: number;
}

function decodedPathForFiltering(rawPath: RawPath): string {
  // ADR-027/§7.4.1: filtering derives from raw bytes via Node UTF-8 decoding
  // (replacement decoding for invalid sequences), never from display.
  return Buffer.from(rawPath.rawBase64, "base64").toString("utf8");
}

/**
 * Scan validated in-memory Git blob contents under the identical policy as
 * `scanRepository` (ADR-017/023/027, M2-6): same classification, caps,
 * ignore/exclusion semantics and gap generation, with no filesystem access
 * and no temporary materialization. RawPath identity is re-validated
 * (digest over decoded bytes); display collisions fail `E_PATH_ESCAPE`.
 * The manifest root is the synthetic `"/"` anchor (never a host path).
 */
export function scanVirtualFiles(
  inputs: readonly VirtualFileInput[],
  configInput: ScanConfigInput = {},
): ScanManifest {
  const config = resolveScanConfig(configInput);
  const gaps = new GapCollector(config.maxGaps);
  const unsupported = new Map<string, number>();
  const files: ScannedFile[] = [];

  interface Entry {
    readonly rawPath: RawPath;
    readonly display: string;
    readonly decoded: string;
    readonly content: Buffer;
    /** Effective size for cap accounting (`declaredSize` for sentinels). */
    readonly effectiveSize: number;
  }
  const entries: Entry[] = [];
  const byRawBase64 = new Map<string, string>();
  const byDisplay = new Map<string, string>();
  for (const input of inputs) {
    const bytes = Buffer.from(input.rawPath.rawBase64, "base64");
    if (bytes.toString("base64") !== input.rawPath.rawBase64) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        "Virtual file rawBase64 is not canonical base64.",
      );
    }
    if (hashBuffer(bytes) !== input.rawPath.rawDigest) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        "Virtual file rawDigest does not match raw path bytes.",
      );
    }
    if (bytes.length === 0 || bytes.includes(0)) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        "Virtual file raw path is empty or contains NUL.",
      );
    }
    const previousDisplay = byRawBase64.get(input.rawPath.rawBase64);
    if (previousDisplay !== undefined) {
      gaps.add("scan-error", "Duplicate virtual path skipped.", input.rawPath.display);
      continue;
    }
    const previousRaw = byDisplay.get(input.rawPath.display);
    if (previousRaw !== undefined && previousRaw !== input.rawPath.rawBase64) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        "Virtual file display path collides across distinct raw paths.",
        { path: input.rawPath.display },
      );
    }
    const declared = input.declaredSize;
    if (declared !== undefined) {
      if (!Number.isSafeInteger(declared) || declared < 0) {
        throw new ChangeImpactError(
          "E_USAGE",
          "Virtual file declaredSize must be a non-negative safe integer.",
        );
      }
      if (declared < input.content.length) {
        throw new ChangeImpactError(
          "E_USAGE",
          "Virtual file declaredSize is smaller than its content.",
        );
      }
      if (declared !== input.content.length && declared <= config.maxFileBytes) {
        throw new ChangeImpactError(
          "E_USAGE",
          "Virtual file declaredSize sentinel must exceed the scan file-size cap.",
        );
      }
    }
    byRawBase64.set(input.rawPath.rawBase64, input.rawPath.display);
    byDisplay.set(input.rawPath.display, input.rawPath.rawBase64);
    entries.push({
      rawPath: input.rawPath,
      display: input.rawPath.display,
      decoded: decodedPathForFiltering(input.rawPath),
      content: Buffer.from(input.content),
      effectiveSize: declared ?? input.content.length,
    });
  }
  entries.sort((a, b) => compareCodeUnits(a.display, b.display));

  // Entry/dir caps mirror the filesystem walker's accounting. Counting is
  // conservative: entries under hard-ignored directories still count here
  // (the walker never descends into them), so a snapshot committing a huge
  // tree under e.g. `node_modules/` can hit `maxEntries` where a filesystem
  // scan of the same tree would not. Caps are hard failures either way.
  const directorySet = new Set<string>();
  for (const entry of entries) {
    const segments = entry.decoded.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      directorySet.add(segments.slice(0, depth).join("/"));
    }
  }
  if (1 + directorySet.size > config.maxDirectories) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Directory count exceeds the configured maximum of ${config.maxDirectories}.`,
      { maxDirectories: config.maxDirectories },
    );
  }
  if (entries.length + directorySet.size > config.maxEntries) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Visited entry count exceeds the configured maximum of ${config.maxEntries}.`,
      { maxEntries: config.maxEntries },
    );
  }

  const ignoreTexts: string[] = [];
  for (const name of [".gitignore", ".changeimpactignore"]) {
    const ignoreEntry = entries.find((e) => e.display === name);
    if (ignoreEntry === undefined) continue;
    const cap = Math.min(config.maxFileBytes, 1024 * 1024);
    if (ignoreEntry.effectiveSize > cap) {
      gaps.add(
        "file-too-large",
        `Ignore file exceeds the ${cap}-byte read cap and was not applied.`,
        name,
      );
      continue;
    }
    ignoreTexts.push(ignoreEntry.content.toString("utf8"));
  }
  let ignoreRules: Ignore;
  try {
    ignoreRules = ignore().add(ignoreTexts.join("\n"));
  } catch {
    gaps.add(
      "scan-error",
      "Ignore rules could not be parsed; continuing with built-in ignores only.",
    );
    ignoreRules = ignore();
  }
  const excludeMatcher =
    config.exclude.length === 0 ? () => false : picomatch(config.exclude, { dot: true });
  const includeMatcher =
    config.include.length === 0
      ? null
      : picomatch(config.include, { dot: true });
  let scopeExcluded = 0;

  const tooDeepDirectories = new Set<string>();
  let totalBytes = 0;

  // The `ignore` matcher throws on paths outside its relative-path contract;
  // unsafe decoded paths (absolute, empty/dot/dot-dot segments) are gapped
  // here instead, mirroring manifest eligibility (ADR-027 identity layer
  // still preserves the raw bytes upstream).
  const safeIgnores = (patternPath: string): boolean => {
    try {
      return ignoreRules.ignores(patternPath);
    } catch {
      return false;
    }
  };

  for (const entry of entries) {
    const segments = entry.decoded.split("/");
    if (
      entry.decoded.startsWith("/") ||
      segments.some((s) => s === "" || s === "." || s === "..")
    ) {
      gaps.add(
        "path-escape",
        "Virtual path is not a safe relative POSIX path.",
        entry.display,
      );
      continue;
    }
    const basename = segments[segments.length - 1] as string;
    const ancestorDirs: string[] = [];
    const ancestorDisplays: string[] = [];
    const displaySegments = entry.display.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      ancestorDirs.push(segments.slice(0, depth).join("/"));
      // Display segments align 1:1 with decoded segments (escaped sequences
      // never contain `/`); gaps always report the display form (ADR-027).
      ancestorDisplays.push(displaySegments.slice(0, depth).join("/"));
    }
    if (ancestorDirs.some((dir) => isHardIgnoredDirectory(dir.split("/").at(-1) as string))) {
      continue;
    }
    if (isHardIgnoredFile(basename)) {
      continue;
    }
    if (ancestorDirs.some((dir) => safeIgnores(`${dir}/`))) {
      continue;
    }
    if (safeIgnores(entry.decoded)) {
      continue;
    }
    if (
      ancestorDirs.some((dir) => isExcluded(excludeMatcher, dir)) ||
      isExcluded(excludeMatcher, entry.decoded)
    ) {
      scopeExcluded += 1;
      continue;
    }
    if (includeMatcher !== null && !includeMatcher(entry.decoded)) {
      scopeExcluded += 1;
      continue;
    }
    const tooDeepIndex = ancestorDirs.findIndex(
      (dir) => dir.split("/").length > config.maxDepth,
    );
    if (tooDeepIndex >= 0) {
      const tooDeepAncestor = ancestorDirs[tooDeepIndex] as string;
      if (!tooDeepDirectories.has(tooDeepAncestor)) {
        tooDeepDirectories.add(tooDeepAncestor);
        gaps.add(
          "scan-depth-limit",
          `Directory depth exceeded the configured maximum of ${config.maxDepth}.`,
          ancestorDisplays[tooDeepIndex] as string,
        );
      }
      continue;
    }

    const classification = classifyPath(entry.decoded);
    if (classification === undefined) {
      const dot = entry.decoded.lastIndexOf(".");
      const extension = dot >= 0 ? entry.decoded.slice(dot) : "(none)";
      unsupported.set(extension, (unsupported.get(extension) ?? 0) + 1);
      continue;
    }
    if (entry.effectiveSize > config.maxFileBytes) {
      gaps.add(
        "file-too-large",
        `File exceeds the configured maximum of ${config.maxFileBytes} bytes.`,
        entry.display,
      );
      continue;
    }
    totalBytes += entry.effectiveSize;
    if (totalBytes > config.maxTotalBytes) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Total scan size exceeds the configured maximum of ${config.maxTotalBytes} bytes.`,
        { maxTotalBytes: config.maxTotalBytes, path: entry.display },
      );
    }
    if (looksBinary(entry.content)) {
      gaps.add(
        "binary-file",
        "Binary content detected; file was not parsed.",
        entry.display,
      );
      continue;
    }
    files.push({
      path: entry.display,
      language: classification.language,
      role: classification.role,
      isTest: classification.isTest,
      size: entry.effectiveSize,
      contentHash: hashBuffer(entry.content),
      content: entry.content.toString("utf8"),
    });
    if (files.length > config.maxFiles) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `File count exceeds the configured maximum of ${config.maxFiles}.`,
        { maxFiles: config.maxFiles, path: entry.display },
      );
    }
  }

  if (scopeExcluded > 0) {
    gaps.addScopeExcluded(scopeExcluded);
  }
  return finishManifest("/", files, unsupported, gaps);
}
