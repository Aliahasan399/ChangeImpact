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

  finish(): AnalysisGap[] {
    if (this.#dropped > 0) {
      this.#gaps.push({
        code: "gap-limit",
        detail: "Additional gaps were omitted after the gap limit was reached.",
        count: this.#dropped,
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
