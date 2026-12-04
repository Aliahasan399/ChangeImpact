import path from "node:path";
import ts from "typescript";
import {
  ChangeImpactError,
  type ScanManifest,
} from "@changeimpact/core";
import {
  canonicalPathKey,
  normalizeManifestPath,
  prepareManifestFiles,
  type PreparedManifestFile,
} from "./manifest.js";

function normalizeAbsolutePath(fileName: string): string {
  return normalizeManifestPath(path.resolve(fileName));
}

function virtualPathKey(fileName: string): string {
  const normalized = normalizeManifestPath(fileName);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isInsideVirtual(root: string, candidate: string): boolean {
  const relative = path.posix.relative(virtualPathKey(root), virtualPathKey(candidate));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith("../") &&
      !path.posix.isAbsolute(relative))
  );
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface DirectoryIndex {
  /** Canonical keys of every directory backed by the manifest. */
  directories: Set<string>;
  /** Canonical parent key -> direct child directory names, sorted on read. */
  children: Map<string, Set<string>>;
}

interface VirtualFileSystem {
  /** Canonical directory key -> sorted child file names. */
  filesByDirectory: Map<string, string[]>;
  /** Canonical parent directory key -> sorted child directory names. */
  directoriesByParent: Map<string, string[]>;
}

function addChild(
  children: Map<string, Set<string>>,
  parentKey: string,
  name: string,
): void {
  const existing = children.get(parentKey);
  if (existing === undefined) {
    children.set(parentKey, new Set([name]));
    return;
  }
  existing.add(name);
}

function buildDirectoryIndex(
  root: string,
  entries: readonly PreparedManifestFile[],
): DirectoryIndex {
  const virtualRoot = root;
  const rootKey = virtualPathKey(virtualRoot);
  const directories = new Set<string>([rootKey]);
  const children = new Map<string, Set<string>>();

  for (const { absolute } of entries) {
    let directory = path.posix.dirname(absolute);
    while (isInsideVirtual(virtualRoot, directory)) {
      const key = virtualPathKey(directory);
      directories.add(key);
      if (key === rootKey) {
        break;
      }
      const parent = path.posix.dirname(directory);
      addChild(
        children,
        virtualPathKey(parent),
        path.posix.basename(directory),
      );
      directory = parent;
    }
  }

  return { directories, children };
}

function buildVirtualFileSystem(
  root: string,
  entries: readonly PreparedManifestFile[],
): VirtualFileSystem {
  const virtualRoot = root;
  const rootKey = virtualPathKey(virtualRoot);
  const filesByDirectory = new Map<string, string[]>();
  const directoriesByParent = new Map<string, string[]>();
  const directoryChildren = new Map<string, Set<string>>();

  for (const { absolute } of entries) {
    const file = absolute;
    const directory = path.posix.dirname(file);
    const fileName = path.posix.basename(file);
    const directoryKey = virtualPathKey(directory);
    const files = filesByDirectory.get(directoryKey);
    if (files === undefined) {
      filesByDirectory.set(directoryKey, [fileName]);
    } else {
      files.push(fileName);
    }

    let current = directory;
    while (isInsideVirtual(virtualRoot, current)) {
      const key = virtualPathKey(current);
      if (key === rootKey) {
        break;
      }
      const parent = path.posix.dirname(current);
      const parentKey = virtualPathKey(parent);
      addChild(directoryChildren, parentKey, path.posix.basename(current));
      current = parent;
    }
  }

  for (const files of filesByDirectory.values()) {
    files.sort(compareCodeUnits);
  }
  for (const [parent, children] of directoryChildren) {
    directoriesByParent.set(parent, [...children].sort(compareCodeUnits));
  }

  return { filesByDirectory, directoriesByParent };
}

function scriptKind(fileName: string): ts.ScriptKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  ) {
    return ts.ScriptKind.JS;
  }
  if (lower.endsWith(".json")) return ts.ScriptKind.JSON;
  return ts.ScriptKind.TS;
}

interface VirtualFileSystemEntries {
  files: string[];
  directories: string[];
}

interface TsMatchFiles {
  (
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (directory: string) => VirtualFileSystemEntries,
    realpath: (fileName: string) => string,
  ): string[];
}

// `matchFiles` is present in the pinned TypeScript 6.0.3 runtime but is not part
// of the public .d.ts surface. Keep the signature narrow and fail loudly if a
// future TypeScript upgrade removes it.
const matchFiles = (ts as unknown as { matchFiles?: TsMatchFiles }).matchFiles;

export interface AllowlistHost {
  host: ts.CompilerHost;
  moduleHost: ts.ModuleResolutionHost;
  isAllowed(fileName: string): boolean;
}

/**
 * Build a CompilerHost that can read only files present in the ScanManifest
 * (plus TypeScript's own lib files). This is the enforcement point for
 * ADR-017/ADR-021: imports outside the manifest become unresolved rather than
 * being silently parsed.
 *
 * Repository directory existence, directory and file listings, and realpath
 * are derived from the manifest so that module resolution cannot observe live
 * repository directories that are absent from the captured snapshot. TypeScript's
 * own library directory remains a trusted toolchain boundary and is still served
 * by the real system host.
 *
 * Repository file enumeration delegates include/exclude/depth matching to the
 * installed TypeScript matcher, backed only by manifest entries; it never reads
 * the live repository filesystem.
 */
export function createAllowlistHost(
  manifest: ScanManifest,
  options: ts.CompilerOptions,
): AllowlistHost {
  const root = normalizeAbsolutePath(manifest.root);
  const virtualRoot = root;
  const libDirectory = path.dirname(ts.getDefaultLibFilePath(options));
  const libRoot = normalizeManifestPath(libDirectory);
  if (isInsideVirtual(libRoot, root)) {
    throw new ChangeImpactError(
      "E_REPO_INVALID",
      "Repository root is equal to or nested inside the TypeScript library directory.",
      { root, libDirectory },
    );
  }
  const entries = prepareManifestFiles(manifest);
  const contentByKey = new Map<string, string>();
  for (const { file, absolute } of entries) {
    contentByKey.set(canonicalPathKey(absolute), file.content);
  }
  const allowedFiles = new Set(contentByKey.keys());
  const directoryIndex = buildDirectoryIndex(root, entries);
  const virtualFileSystem = buildVirtualFileSystem(root, entries);
  const base = ts.createCompilerHost(options, true);

  function isLibraryPath(fileName: string): boolean {
    return isInsideVirtual(libRoot, normalizeAbsolutePath(fileName));
  }

  function isLibraryFile(fileName: string): boolean {
    const resolved = normalizeAbsolutePath(fileName);
    return (
      isInsideVirtual(libRoot, resolved) && resolved.toLowerCase().endsWith(".d.ts")
    );
  }

  function isAllowed(fileName: string): boolean {
    return allowedFiles.has(canonicalPathKey(fileName)) || isLibraryFile(fileName);
  }

  function directoryExists(directoryName: string): boolean {
    if (isLibraryPath(directoryName)) {
      return base.directoryExists?.(directoryName) ?? false;
    }
    return directoryIndex.directories.has(
      virtualPathKey(normalizeAbsolutePath(directoryName)),
    );
  }

  function getDirectories(directoryName: string): string[] {
    if (isLibraryPath(directoryName)) {
      return base.getDirectories?.(directoryName) ?? [];
    }
    const children = directoryIndex.children.get(
      virtualPathKey(normalizeAbsolutePath(directoryName)),
    );
    return children === undefined
      ? []
      : [...children].sort(compareCodeUnits);
  }

  function getVirtualFileSystemEntries(
    directory: string,
  ): VirtualFileSystemEntries {
    const key = virtualPathKey(directory);
    return {
      files: virtualFileSystem.filesByDirectory.get(key) ?? [],
      directories: virtualFileSystem.directoriesByParent.get(key) ?? [],
    };
  }

  function readDirectory(
    directoryName: string,
    extensions?: readonly string[],
    excludes?: readonly string[],
    includes?: readonly string[],
    depth?: number,
  ): string[] {
    if (isLibraryPath(directoryName)) {
      return (
        base.readDirectory?.(
          directoryName,
          extensions ?? [],
          excludes ?? [],
          includes ?? [],
          depth,
        ) ?? []
      );
    }
    const directory = normalizeAbsolutePath(directoryName);
    if (!isInsideVirtual(root, directory)) {
      return [];
    }
    if (!directoryIndex.directories.has(virtualPathKey(directory))) {
      return [];
    }
    if (matchFiles === undefined) {
      throw new Error(
        "TypeScript matchFiles API is not available in the installed TypeScript version.",
      );
    }
    // Include/exclude, extension, and depth semantics are deliberately delegated
    // to TypeScript's matcher. Depth is passed through unchanged.
    return matchFiles(
      directory,
      extensions,
      excludes,
      includes,
      process.platform !== "win32",
      virtualRoot,
      depth,
      getVirtualFileSystemEntries,
      virtualPathKey,
    );
  }

  function realpath(fileName: string): string {
    if (isLibraryPath(fileName)) {
      return base.realpath?.(fileName) ?? fileName;
    }
    // Manifest-backed repository paths are already canonical inputs from
    // repo-intel. Returning them unchanged keeps resolution deterministic and
    // avoids live filesystem aliases (symlinks/junctions) influencing identity.
    return normalizeAbsolutePath(fileName);
  }

  const host: ts.CompilerHost = {
    ...base,
    getCurrentDirectory: () => root,
    fileExists: (fileName) => {
      if (contentByKey.has(canonicalPathKey(fileName))) {
        return true;
      }
      return isLibraryFile(fileName) && base.fileExists(fileName);
    },
    readFile: (fileName) => {
      const content = contentByKey.get(canonicalPathKey(fileName));
      if (content !== undefined) {
        return content;
      }
      return isLibraryFile(fileName) ? base.readFile(fileName) : undefined;
    },
    getSourceFile: (fileName, languageVersionOrOptions) => {
      const content = contentByKey.get(canonicalPathKey(fileName));
      if (content !== undefined) {
        return ts.createSourceFile(
          fileName,
          content,
          languageVersionOrOptions,
          true,
          scriptKind(fileName),
        );
      }
      if (isLibraryFile(fileName)) {
        return base.getSourceFile(fileName, languageVersionOrOptions);
      }
      return undefined;
    },
    writeFile: () => undefined,
    directoryExists,
    getDirectories,
    readDirectory,
    realpath,
  };

  const moduleHost: ts.ModuleResolutionHost = {
    fileExists: (fileName) => host.fileExists(fileName),
    readFile: (fileName) => host.readFile(fileName),
    directoryExists: (directoryName) =>
      host.directoryExists?.(directoryName) ?? false,
    getDirectories: (directoryName) => host.getDirectories?.(directoryName) ?? [],
    realpath: (fileName) => host.realpath?.(fileName) ?? fileName,
    getCurrentDirectory: () => root,
  };

  return { host, moduleHost, isAllowed };
}
