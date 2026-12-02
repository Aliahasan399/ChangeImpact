import path from "node:path";
import ts from "typescript";
import type { ScanManifest } from "@changeimpact/core";
import { compilerPath } from "./paths.js";

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function canonicalKey(fileName: string): string {
  const resolved = compilerPath(fileName);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
 */
export function createAllowlistHost(
  manifest: ScanManifest,
  options: ts.CompilerOptions,
): AllowlistHost {
  const contentByKey = new Map<string, string>();
  for (const file of manifest.files) {
    contentByKey.set(
      canonicalKey(path.resolve(manifest.root, file.path)),
      file.content,
    );
  }
  const allowedFiles = new Set(contentByKey.keys());
  const libDirectory = path.dirname(ts.getDefaultLibFilePath(options));
  const base = ts.createCompilerHost(options, true);

  function isLibraryFile(fileName: string): boolean {
    const resolved = path.resolve(fileName);
    return (
      isInside(libDirectory, resolved) && resolved.toLowerCase().endsWith(".d.ts")
    );
  }

  function isAllowed(fileName: string): boolean {
    return (
      allowedFiles.has(canonicalKey(fileName)) ||
      isLibraryFile(fileName)
    );
  }

  const host: ts.CompilerHost = {
    ...base,
    getCurrentDirectory: () => manifest.root,
    fileExists: (fileName) => {
      if (contentByKey.has(canonicalKey(fileName))) {
        return true;
      }
      return isLibraryFile(fileName) && base.fileExists(fileName);
    },
    readFile: (fileName) => {
      const content = contentByKey.get(canonicalKey(fileName));
      if (content !== undefined) {
        return content;
      }
      return isLibraryFile(fileName) ? base.readFile(fileName) : undefined;
    },
    getSourceFile: (fileName, languageVersionOrOptions) => {
      const content = contentByKey.get(canonicalKey(fileName));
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
  };

  const moduleHost: ts.ModuleResolutionHost = {
    fileExists: (fileName) => host.fileExists(fileName),
    readFile: (fileName) => host.readFile(fileName),
    directoryExists: (directoryName) =>
      base.directoryExists?.(directoryName) ?? false,
    getDirectories: (directoryName) => base.getDirectories?.(directoryName) ?? [],
    realpath: (fileName) => base.realpath?.(fileName) ?? fileName,
    getCurrentDirectory: () => manifest.root,
  };

  return { host, moduleHost, isAllowed };
}
