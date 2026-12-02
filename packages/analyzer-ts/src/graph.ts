import path from "node:path";
import ts from "typescript";
import {
  dependencyEdgeId,
  toPosixPath,
  type DependencyEdge,
  type EdgeKind,
  type FileNode,
  type ScanManifest,
  type ScannedFile,
  type SymbolNode,
} from "@changeimpact/core";
import type { GapStore } from "./gaps.js";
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

function relativeKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

export interface GraphResult {
  edges: DependencyEdge[];
  externalImports: number;
  unresolvedImports: number;
  fileEdgeCount: number;
  symbolEdgeCount: number;
}

export interface GraphInput {
  manifest: ScanManifest;
  sourceFiles: ScannedFile[];
  fileNodesByPath: Map<string, FileNode>;
  options: ts.CompilerOptions;
  moduleHost: ts.ModuleResolutionHost;
  program: ts.Program;
  checker: ts.TypeChecker;
  symbolByNode: Map<ts.Node, SymbolNode>;
  gaps: GapStore;
  maxEdges: number;
  maxIdentifiersPerFile: number;
}

interface ModuleReference {
  specifier: string;
  kind: EdgeKind;
  spanStart: number;
  spanEnd: number;
}

function isInternalSpecifier(
  specifier: string,
  options: ts.CompilerOptions,
): boolean {
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("\\")
  ) {
    return true;
  }
  for (const pattern of Object.keys(options.paths ?? {})) {
    const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    if (prefix.length > 0 && specifier.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function collectModuleReferences(
  sourceFile: ts.SourceFile,
  relativePath: string,
  gaps: GapStore,
): ModuleReference[] {
  const references: ModuleReference[] = [];

  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const typeOnly = statement.importClause?.isTypeOnly ?? false;
      references.push({
        specifier: statement.moduleSpecifier.text,
        kind: typeOnly ? "type-import" : "import",
        spanStart: statement.moduleSpecifier.getStart(sourceFile),
        spanEnd: statement.moduleSpecifier.getEnd(),
      });
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      statement.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(statement.moduleReference.expression)
    ) {
      references.push({
        specifier: statement.moduleReference.expression.text,
        kind: "require",
        spanStart: statement.moduleReference.expression.getStart(sourceFile),
        spanEnd: statement.moduleReference.expression.getEnd(),
      });
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      references.push({
        specifier: statement.moduleSpecifier.text,
        kind: "re-export",
        spanStart: statement.moduleSpecifier.getStart(sourceFile),
        spanEnd: statement.moduleSpecifier.getEnd(),
      });
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const isRequire =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;

      if (isRequire || isDynamicImport) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument)) {
          references.push({
            specifier: argument.text,
            kind: isRequire ? "require" : "dynamic-import",
            spanStart: argument.getStart(sourceFile),
            spanEnd: argument.getEnd(),
          });
        } else {
          gaps.add(
            "dynamic-specifier",
            "Import or require argument is not a string literal.",
            relativePath,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return references;
}

function isImportExportName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isExternalModuleReference(parent) ||
    ts.isImportEqualsDeclaration(parent)
  );
}

function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent)
  ) {
    return parent.name === node;
  }
  return false;
}

function isTypeContext(node: ts.Node): boolean {
  let current: ts.Node | undefined = node;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (
      ts.isTypeNode(current) ||
      ts.isTypeParameterDeclaration(current) ||
      ts.isExpressionWithTypeArguments(current) ||
      ts.isHeritageClause(current)
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function isCallTarget(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
    parent.expression === node
  );
}

function findEnclosingSymbol(
  node: ts.Node,
  symbolByNode: Map<ts.Node, SymbolNode>,
): SymbolNode | undefined {
  let current = node.parent;
  while (current !== undefined) {
    const symbol = symbolByNode.get(current);
    if (symbol !== undefined) {
      return symbol;
    }
    if (ts.isSourceFile(current)) {
      return undefined;
    }
    current = current.parent;
  }
  return undefined;
}

export function buildGraph(input: GraphInput): GraphResult {
  const {
    manifest,
    sourceFiles,
    fileNodesByPath,
    options,
    moduleHost,
    program,
    checker,
    symbolByNode,
    gaps,
    maxEdges,
    maxIdentifiersPerFile,
  } = input;

  const edges: DependencyEdge[] = [];
  const seen = new Set<string>();
  const sourceByPath = new Map<string, ScannedFile>();
  for (const file of sourceFiles) {
    sourceByPath.set(relativeKey(file.path), file);
  }

  let externalImports = 0;
  let unresolvedImports = 0;
  let fileEdgeCount = 0;
  let symbolEdgeCount = 0;
  let edgeLimitReported = false;

  function addEdge(edge: DependencyEdge): boolean {
    if (seen.has(edge.id)) {
      return true;
    }
    if (edges.length >= maxEdges) {
      if (!edgeLimitReported) {
        gaps.add(
          "edge-limit",
          `Graph construction stopped at the configured maximum of ${maxEdges} edges.`,
        );
        edgeLimitReported = true;
      }
      return false;
    }
    seen.add(edge.id);
    edges.push(edge);
    if (
      edge.kind === "symbol-reference" ||
      edge.kind === "call" ||
      edge.kind === "type-reference"
    ) {
      symbolEdgeCount += 1;
    } else {
      fileEdgeCount += 1;
    }
    return true;
  }

  function resolveTarget(
    specifier: string,
    containingFile: ScannedFile,
  ): ScannedFile | undefined {
    const containingAbsolute = compilerPath(
      path.resolve(manifest.root, containingFile.path),
    );
    let resolved: ts.ResolvedModuleFull | undefined;
    try {
      resolved = ts.resolveModuleName(
        specifier,
        containingAbsolute,
        options,
        moduleHost,
      ).resolvedModule;
    } catch {
      gaps.add(
        "unresolved-module",
        "Module resolution threw while resolving an internal or external specifier.",
        containingFile.path,
      );
      unresolvedImports += 1;
      return undefined;
    }

    if (resolved === undefined) {
      if (isInternalSpecifier(specifier, options)) {
        gaps.add(
          "unresolved-module",
          "Internal module specifier could not be resolved.",
          containingFile.path,
        );
        unresolvedImports += 1;
      } else {
        externalImports += 1;
      }
      return undefined;
    }

    const resolvedAbsolute = path.resolve(resolved.resolvedFileName);
    if (!isInside(manifest.root, resolvedAbsolute)) {
      if (isInternalSpecifier(specifier, options)) {
        gaps.add(
          "path-escape",
          "Resolved module escapes the repository root.",
          containingFile.path,
        );
        unresolvedImports += 1;
      } else {
        externalImports += 1;
      }
      return undefined;
    }

    const relative = toPosixPath(path.relative(manifest.root, resolvedAbsolute));
    const target = sourceByPath.get(relativeKey(relative));
    if (target === undefined) {
      gaps.add(
        "file-not-in-manifest",
        `Resolved module ${relative} is not part of the scan manifest.`,
        containingFile.path,
      );
      unresolvedImports += 1;
      return undefined;
    }
    return target;
  }

  for (const sourceFile of sourceFiles) {
    const fileNode = fileNodesByPath.get(sourceFile.path);
    if (fileNode === undefined) {
      continue;
    }
    const fileNodeId = fileNode.id;
    const programSource = program.getSourceFile(
      compilerPath(path.resolve(manifest.root, sourceFile.path)),
    );
    if (programSource === undefined) {
      gaps.add(
        "project-load-error",
        "File is present in the manifest but missing from the TypeScript program.",
        sourceFile.path,
      );
      continue;
    }

    for (const reference of collectModuleReferences(programSource, sourceFile.path, gaps)) {
      const target = resolveTarget(reference.specifier, sourceFile);
      if (target === undefined) {
        continue;
      }
      const targetNode = fileNodesByPath.get(target.path);
      if (targetNode === undefined) {
        continue;
      }
      const certainty =
        reference.kind === "dynamic-import" || reference.kind === "require"
          ? "probable"
          : "confirmed";
      addEdge({
        id: dependencyEdgeId(
          fileNode.id,
          targetNode.id,
          reference.kind,
          reference.spanStart,
        ),
        fromId: fileNode.id,
        toId: targetNode.id,
        fromType: "file",
        toType: "file",
        kind: reference.kind,
        certainty,
        confidence: certainty === "confirmed" ? 0.95 : 0.85,
        resolved: true,
        specifier: reference.specifier,
        spanStart: reference.spanStart,
        spanEnd: reference.spanEnd,
      });
    }

    let identifiers = 0;
    let truncated = false;

    function visit(node: ts.Node): void {
      if (truncated) {
        return;
      }
      if (ts.isIdentifier(node) && node.text.length > 0) {
        identifiers += 1;
        if (identifiers > maxIdentifiersPerFile) {
          gaps.add(
            "reference-analysis-truncated",
            `Reference analysis stopped at ${maxIdentifiersPerFile} identifiers.`,
            sourceFile.path,
          );
          truncated = true;
          return;
        }
        processIdentifier(node);
      }
      ts.forEachChild(node, visit);
    }

    function processIdentifier(node: ts.Identifier): void {
      if (isImportExportName(node) || isDeclarationName(node)) {
        return;
      }

      let symbol: ts.Symbol | undefined;
      try {
        symbol = checker.getSymbolAtLocation(node);
      } catch {
        return;
      }
      if (symbol === undefined) {
        return;
      }
      if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {
          return;
        }
      }

      let target: SymbolNode | undefined;
      for (const declaration of symbol.declarations ?? []) {
        target = symbolByNode.get(declaration);
        if (target !== undefined) {
          break;
        }
      }
      if (target === undefined) {
        return;
      }

      const enclosing = findEnclosingSymbol(node, symbolByNode);
      if (enclosing?.id === target.id) {
        return;
      }

      const kind: EdgeKind = isCallTarget(node)
        ? "call"
        : isTypeContext(node)
          ? "type-reference"
          : "symbol-reference";
      const fromId = enclosing?.id ?? fileNodeId;
      const fromType = enclosing === undefined ? "file" : "symbol";
      addEdge({
        id: dependencyEdgeId(fromId, target.id, kind, node.getStart(programSource)),
        fromId,
        toId: target.id,
        fromType,
        toType: "symbol",
        kind,
        certainty: "confirmed",
        confidence: 0.95,
        resolved: true,
        specifier: target.name,
        spanStart: node.getStart(programSource),
        spanEnd: node.getEnd(),
      });
    }

    visit(programSource);
  }

  edges.sort((a, b) => {
    const aSpan = a.spanStart ?? -1;
    const bSpan = b.spanStart ?? -1;
    return (
      (a.fromId < b.fromId ? -1 : a.fromId > b.fromId ? 1 : 0) ||
      (a.toId < b.toId ? -1 : a.toId > b.toId ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
      aSpan - bSpan ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  });

  return {
    edges,
    externalImports,
    unresolvedImports,
    fileEdgeCount,
    symbolEdgeCount,
  };
}
