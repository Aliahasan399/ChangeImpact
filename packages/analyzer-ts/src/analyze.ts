import path from "node:path";
import ts from "typescript";
import {
  ChangeImpactError,
  errorMessage,
  fileId,
  type AnalysisArtifacts,
  type AnalysisStats,
  type FileNode,
  type ScanManifest,
  type SourceLanguage,
  type SymbolNode,
} from "@changeimpact/core";
import { buildGraph } from "./graph.js";
import { GapStore } from "./gaps.js";
import { createAllowlistHost } from "./host.js";
import { collectPackages, nearestPackageName } from "./packages.js";
import { compilerPath } from "./paths.js";
import { loadProjectOptions } from "./project.js";
import { extractSymbols } from "./symbols.js";

export const ANALYZER_TS_VERSION = "0.1.0";

export interface AnalyzerOptions {
  maxSymbols?: number;
  maxEdges?: number;
  maxIdentifiersPerFile?: number;
}

const DEFAULTS: Required<AnalyzerOptions> = {
  maxSymbols: 200_000,
  maxEdges: 500_000,
  maxIdentifiersPerFile: 100_000,
};

function lineCount(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return text.split(/\r\n|\r|\n/).length;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertManifestPaths(manifest: ScanManifest): void {
  const root = path.resolve(manifest.root);
  for (const file of manifest.files) {
    if (file.path.length === 0 || file.path.includes("\0")) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        "Manifest contains an invalid empty or NUL-containing path.",
      );
    }
    const absolute = path.resolve(root, file.path);
    const relative = path.relative(root, absolute);
    if (
      path.isAbsolute(file.path) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new ChangeImpactError(
        "E_PATH_ESCAPE",
        `Manifest path escapes the repository root: ${file.path}`,
      );
    }
  }
}

function diagnosticText(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
}

export async function analyzeManifest(
  manifest: ScanManifest,
  inputOptions: AnalyzerOptions = {},
): Promise<AnalysisArtifacts> {
  const options = { ...DEFAULTS, ...inputOptions };
  assertManifestPaths(manifest);
  const gaps = new GapStore();
  const sourceFiles = manifest.files.filter(
    (file) => file.language !== "json" && file.role !== "config",
  );
  const packageInfos = collectPackages(manifest, gaps);

  const fileNodes: FileNode[] = sourceFiles.map((file) => {
    const packageName = nearestPackageName(
      path.resolve(manifest.root, file.path),
      packageInfos,
    );
    const node: FileNode = {
      id: fileId(file.path),
      path: file.path,
      language: file.language as SourceLanguage,
      contentHash: file.contentHash,
      loc: lineCount(file.content),
      isTest: file.isTest,
    };
    if (packageName !== undefined) {
      node.packageName = packageName;
    }
    return node;
  });

  const fileNodesByPath = new Map<string, FileNode>();
  for (const node of fileNodes) {
    fileNodesByPath.set(node.path, node);
  }

  const project = loadProjectOptions(manifest, gaps);
  const allowlist = createAllowlistHost(manifest, project.options);
  const rootNames = sourceFiles.map((file) =>
    compilerPath(path.resolve(manifest.root, file.path)),
  );

  let program: ts.Program;
  try {
    program = ts.createProgram({
      rootNames,
      options: project.options,
      host: allowlist.host,
    });
  } catch (error) {
    throw new ChangeImpactError(
      "E_PROJECT_LOAD",
      `TypeScript program could not be created: ${errorMessage(error)}`,
    );
  }

  const checker = program.getTypeChecker();
  const symbols: SymbolNode[] = [];
  const symbolByNode = new Map<ts.Node, SymbolNode>();

  for (const file of sourceFiles) {
    const absolutePath = path.resolve(manifest.root, file.path);
    const sourceFile = program.getSourceFile(compilerPath(absolutePath));
    if (sourceFile === undefined) {
      gaps.add(
        "project-load-error",
        "File is present in the manifest but missing from the TypeScript program.",
        file.path,
      );
      continue;
    }

    const syntactic = program.getSyntacticDiagnostics(sourceFile);
    if (syntactic.length > 0) {
      const first = syntactic[0];
      gaps.add(
        "parse-error",
        `${syntactic.length} syntax diagnostic(s); first: ${
          first === undefined ? "unknown" : diagnosticText(first)
        }`,
        file.path,
        syntactic.length,
      );
    }

    const node = fileNodesByPath.get(file.path);
    if (node === undefined) {
      continue;
    }

    try {
      const extracted = extractSymbols(
        sourceFile,
        node,
        Math.max(0, options.maxSymbols - symbols.length),
        gaps,
      );
      symbols.push(...extracted.symbols);
      for (const [declaration, symbol] of extracted.symbolByNode) {
        symbolByNode.set(declaration, symbol);
      }
    } catch (error) {
      gaps.add(
        "parse-error",
        `Symbol extraction failed: ${errorMessage(error)}`,
        file.path,
      );
    }
  }

  const graph = buildGraph({
    manifest,
    sourceFiles,
    fileNodesByPath,
    options: project.options,
    moduleHost: allowlist.moduleHost,
    program,
    checker,
    symbolByNode,
    gaps,
    maxEdges: options.maxEdges,
    maxIdentifiersPerFile: options.maxIdentifiersPerFile,
  });

  symbols.sort(
    (a, b) =>
      compareCodeUnits(a.path, b.path) ||
      a.startOffset - b.startOffset ||
      compareCodeUnits(a.kind, b.kind) ||
      compareCodeUnits(a.id, b.id),
  );

  const stats: AnalysisStats = {
    fileCount: fileNodes.length,
    symbolCount: symbols.length,
    edgeCount: graph.edges.length,
    fileEdgeCount: graph.fileEdgeCount,
    symbolEdgeCount: graph.symbolEdgeCount,
    externalImports: graph.externalImports,
    unresolvedImports: graph.unresolvedImports,
  };

  return {
    files: fileNodes,
    symbols,
    edges: graph.edges,
    gaps: gaps.values(),
    stats,
    analyzerVersion: ANALYZER_TS_VERSION,
  };
}
