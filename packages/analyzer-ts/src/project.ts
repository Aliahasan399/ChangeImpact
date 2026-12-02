import path from "node:path";
import ts from "typescript";
import type { ScanManifest } from "@changeimpact/core";
import { errorMessage, toPosixPath } from "@changeimpact/core";
import type { GapStore } from "./gaps.js";
import { compilerPath } from "./paths.js";

export interface LoadedProject {
  options: ts.CompilerOptions;
  configPath?: string;
}

function defaultOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    incremental: false,
    composite: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
  };
}

function diagnosticText(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
}

function configKey(fileName: string): string {
  const resolved = compilerPath(fileName);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function loadProjectOptions(
  manifest: ScanManifest,
  gaps: GapStore,
): LoadedProject {
  const configFiles = manifest.files.filter((file) => file.role === "config");
  const configsByKey = new Map<string, string>();
  for (const file of configFiles) {
    configsByKey.set(
      configKey(path.resolve(manifest.root, file.path)),
      file.content,
    );
  }

  const rootConfig = configFiles.find((file) => file.path === "tsconfig.json");
  if (rootConfig === undefined) {
    return { options: defaultOptions() };
  }

  const absoluteConfig = path.resolve(manifest.root, rootConfig.path);
  const readConfig = (fileName: string): string | undefined =>
    configsByKey.get(configKey(fileName));

  let readResult: ReturnType<typeof ts.readConfigFile>;
  try {
    readResult = ts.readConfigFile(absoluteConfig, readConfig);
  } catch (error) {
    gaps.add(
      "project-load-error",
      `tsconfig could not be read: ${errorMessage(error)}`,
      toPosixPath(path.relative(manifest.root, absoluteConfig)),
    );
    return { options: defaultOptions() };
  }

  if (readResult.error !== undefined) {
    gaps.add(
      "project-load-error",
      `tsconfig could not be read: ${diagnosticText(readResult.error)}`,
      toPosixPath(path.relative(manifest.root, absoluteConfig)),
    );
    return { options: defaultOptions() };
  }

  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: true,
    fileExists: (fileName) => readConfig(fileName) !== undefined,
    readFile: (fileName) => readConfig(fileName),
    readDirectory: () => [],
    getCurrentDirectory: () => manifest.root,
  };

  let parsed: ReturnType<typeof ts.parseJsonConfigFileContent>;
  try {
    parsed = ts.parseJsonConfigFileContent(
      readResult.config,
      parseHost,
      manifest.root,
      undefined,
      absoluteConfig,
    );
  } catch (error) {
    gaps.add(
      "project-load-error",
      `tsconfig options could not be parsed: ${errorMessage(error)}`,
      toPosixPath(path.relative(manifest.root, absoluteConfig)),
    );
    return { options: defaultOptions() };
  }

  for (const diagnostic of parsed.errors) {
    // TS18003: no inputs found. The scan manifest is the input list, so the
    // analyzer deliberately does not let tsconfig enumerate files here.
    if (diagnostic.code === 18003) {
      continue;
    }
    gaps.add(
      "project-load-error",
      `tsconfig option error: ${diagnosticText(diagnostic)}`,
      toPosixPath(path.relative(manifest.root, absoluteConfig)),
    );
  }

  const options: ts.CompilerOptions = {
    ...defaultOptions(),
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
    allowJs: true,
    checkJs: false,
    types: [],
    incremental: false,
    composite: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
  };

  if (options.moduleResolution === undefined) {
    options.moduleResolution = ts.ModuleResolutionKind.NodeNext;
  }
  if (options.jsx === undefined) {
    options.jsx = ts.JsxEmit.Preserve;
  }

  // Keep the compiler from chasing arbitrary large declaration trees.
  if (options.maxNodeModuleJsDepth !== undefined) {
    options.maxNodeModuleJsDepth = Math.min(options.maxNodeModuleJsDepth, 2);
  }

  return { options, configPath: absoluteConfig };
}
