import { createHash } from "node:crypto";
import ts from "typescript";
import {
  fileId,
  symbolId,
  type FileNode,
  type SymbolKind,
  type SymbolNode,
} from "@changeimpact/core";
import type { GapStore } from "./gaps.js";

interface ExportMarks {
  exported: Set<string>;
  defaulted: Set<string>;
}

export interface SymbolExtraction {
  symbols: SymbolNode[];
  symbolByNode: Map<ts.Node, SymbolNode>;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeText(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n\r]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getModifiers(node: ts.Node): readonly ts.Modifier[] | undefined {
  return ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

function declarationName(
  node: ts.NamedDeclaration,
  fallback: string,
): string {
  const name = node.name;
  if (name === undefined) {
    return fallback;
  }
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteralLike(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return fallback;
}

function signatureText(node: ts.Node, sourceFile: ts.SourceFile): string {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body !== undefined
  ) {
    return sourceFile.text.slice(node.getStart(sourceFile), node.body.getStart(sourceFile));
  }
  return node.getText(sourceFile);
}

function bodyText(node: ts.Node, sourceFile: ts.SourceFile): string {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body !== undefined
  ) {
    return node.body.getText(sourceFile);
  }
  if (
    (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
    node.initializer !== undefined
  ) {
    return node.initializer.getText(sourceFile);
  }
  return "";
}

function collectExportMarks(sourceFile: ts.SourceFile): ExportMarks {
  const exported = new Set<string>();
  const defaulted = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        const localName = element.propertyName?.text ?? element.name.text;
        if (element.name.text === "default") {
          defaulted.add(localName);
        } else {
          exported.add(localName);
        }
      }
    }

    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      if (ts.isIdentifier(statement.expression)) {
        defaulted.add(statement.expression.text);
      }
    }
  }

  return { exported, defaulted };
}

export function extractSymbols(
  sourceFile: ts.SourceFile,
  file: FileNode,
  maxSymbols: number,
  gaps: GapStore,
): SymbolExtraction {
  const symbols: SymbolNode[] = [];
  const symbolByNode = new Map<ts.Node, SymbolNode>();
  const marks = collectExportMarks(sourceFile);
  let limitReported = false;

  function addSymbol(
    node: ts.Node,
    name: string,
    qualifiedName: string,
    kind: SymbolKind,
    topLevel: boolean,
  ): SymbolNode | undefined {
    if (symbols.length >= maxSymbols) {
      if (!limitReported) {
        gaps.add(
          "symbol-limit",
          `Symbol extraction stopped at the configured maximum of ${maxSymbols}.`,
          file.path,
        );
        limitReported = true;
      }
      return undefined;
    }

    const exported =
      topLevel &&
      (hasModifier(node, ts.SyntaxKind.ExportKeyword) ||
        marks.exported.has(name));
    const defaultExport =
      topLevel &&
      (hasModifier(node, ts.SyntaxKind.DefaultKeyword) ||
        marks.defaulted.has(name));

    const startOffset = node.getStart(sourceFile);
    const endOffset = node.getEnd();
    const start = sourceFile.getLineAndCharacterOfPosition(startOffset);
    const end = sourceFile.getLineAndCharacterOfPosition(
      Math.max(startOffset, endOffset - 1),
    );
    const signatureHash = hashText(
      normalizeText(signatureText(node, sourceFile)),
    );
    const bodyHash = hashText(normalizeText(bodyText(node, sourceFile)));

    const symbol: SymbolNode = {
      id: symbolId(file.path, qualifiedName, startOffset, kind),
      fileId: fileId(file.path),
      path: file.path,
      name,
      qualifiedName,
      kind,
      exported,
      defaultExport,
      startLine: start.line + 1,
      startColumn: start.character + 1,
      endLine: end.line + 1,
      endColumn: end.character + 1,
      startOffset,
      endOffset,
      signatureHash,
      bodyHash,
    };
    symbols.push(symbol);
    symbolByNode.set(node, symbol);
    return symbol;
  }

  function visitStatement(statement: ts.Statement, container?: string): void {
    if (ts.isFunctionDeclaration(statement)) {
      const name = declarationName(statement, "default");
      addSymbol(
        statement,
        name,
        container === undefined ? name : `${container}.${name}`,
        "function",
        container === undefined,
      );
      return;
    }

    if (ts.isClassDeclaration(statement)) {
      const name = declarationName(statement, "default");
      const qualified = container === undefined ? name : `${container}.${name}`;
      addSymbol(statement, name, qualified, "class", container === undefined);
      for (const member of statement.members) {
        if (ts.isConstructorDeclaration(member)) {
          addSymbol(
            member,
            "constructor",
            `${qualified}.constructor`,
            "method",
            false,
          );
        } else if (
          ts.isMethodDeclaration(member) ||
          ts.isGetAccessorDeclaration(member) ||
          ts.isSetAccessorDeclaration(member) ||
          ts.isPropertyDeclaration(member)
        ) {
          const memberName = declarationName(member, "member");
          addSymbol(
            member,
            memberName,
            `${qualified}.${memberName}`,
            ts.isPropertyDeclaration(member) ||
              ts.isGetAccessorDeclaration(member) ||
              ts.isSetAccessorDeclaration(member)
              ? "property"
              : "method",
            false,
          );
        }
      }
      return;
    }

    if (ts.isInterfaceDeclaration(statement)) {
      const name = declarationName(statement, "Interface");
      const qualified = container === undefined ? name : `${container}.${name}`;
      addSymbol(statement, name, qualified, "interface", container === undefined);
      for (const member of statement.members) {
        if (ts.isMethodSignature(member) || ts.isPropertySignature(member)) {
          const memberName = declarationName(member, "member");
          addSymbol(
            member,
            memberName,
            `${qualified}.${memberName}`,
            ts.isMethodSignature(member) ? "method" : "property",
            false,
          );
        }
      }
      return;
    }

    if (ts.isTypeAliasDeclaration(statement)) {
      const name = statement.name.text;
      addSymbol(
        statement,
        name,
        container === undefined ? name : `${container}.${name}`,
        "type",
        container === undefined,
      );
      return;
    }

    if (ts.isEnumDeclaration(statement)) {
      const name = statement.name.text;
      addSymbol(
        statement,
        name,
        container === undefined ? name : `${container}.${name}`,
        "enum",
        container === undefined,
      );
      return;
    }

    if (ts.isModuleDeclaration(statement)) {
      const name = statement.name.text;
      const qualified = container === undefined ? name : `${container}.${name}`;
      addSymbol(statement, name, qualified, "namespace", container === undefined);
      const body = statement.body;
      if (body !== undefined) {
        if (ts.isModuleBlock(body)) {
          for (const child of body.statements) {
            visitStatement(child, qualified);
          }
        } else if (ts.isModuleDeclaration(body)) {
          visitStatement(body, qualified);
        }
      }
      return;
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          const name = declaration.name.text;
          addSymbol(
            declaration,
            name,
            container === undefined ? name : `${container}.${name}`,
            "variable",
            container === undefined,
          );
        }
      }
    }
  }

  for (const statement of sourceFile.statements) {
    visitStatement(statement);
  }

  return { symbols, symbolByNode };
}
