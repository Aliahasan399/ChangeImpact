/**
 * Framework-evidence test detection (ADR-031 §1, P4-1): a file is a
 * candidate test when a path convention matches (`*.test.*`/`*.spec.*`,
 * `__tests__/`, `test/`, `tests/`) and/or a recognized framework import
 * (`vitest`, `jest`, `@jest/globals`, `mocha`, `node:test`, `playwright`)
 * is bound to an actual declaration call (`test`/`it`/`describe`/`suite`/
 * `context` accessed through that binding). Bare identifiers named
 * `test`/`describe`/`it` without a framework import never count.
 * Syntactic only — no program/checker, no execution. Path regexes mirror
 * `@changeimpact/repo-intel` classification (kept in sync by tests).
 */
import ts from "typescript";
import type {
  ScanManifest,
  TestFileInfo,
  TestFramework,
} from "@changeimpact/core";

const TEST_FILE_SUFFIX = /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/iu;

const FRAMEWORK_MODULES = new Map<string, TestFramework>([
  ["vitest", "vitest"],
  ["jest", "jest"],
  ["@jest/globals", "jest"],
  ["mocha", "mocha"],
  ["node:test", "node-test"],
  ["@playwright/test", "playwright"],
  ["playwright/test", "playwright"],
]);

const FRAMEWORK_SUBSTRINGS = [
  "vitest",
  "jest",
  "mocha",
  "node:test",
  "playwright",
];

const DECLARATION_NAMES = new Set(["test", "it", "describe", "suite", "context"]);
const MAX_DECLARATIONS = 100;
const MAX_DECLARATION_LENGTH = 200;

function scriptKind(fileName: string): ts.ScriptKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/u.test(lower)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function pathReasons(path: string): string[] {
  const reasons: string[] = [];
  if (TEST_FILE_SUFFIX.test(path)) reasons.push("path:test-suffix");
  if (/(^|\/)__tests__\//u.test(path)) reasons.push("path:__tests__");
  if (/(^|\/)(test|tests)\//u.test(path)) reasons.push("path:test-directory");
  return reasons;
}

interface Binding {
  readonly framework: TestFramework;
  readonly moduleName: string;
  /** Imported (exported) name, or undefined for default/namespace bindings. */
  readonly importedName?: string;
  readonly kind: "named" | "default" | "namespace";
}

export function detectTestFiles(manifest: ScanManifest): TestFileInfo[] {
  const results: TestFileInfo[] = [];

  for (const file of manifest.files) {
    const reasons = pathReasons(file.path);
    const isPathTest = reasons.length > 0;
    const mightHaveFramework = FRAMEWORK_SUBSTRINGS.some((token) =>
      file.content.includes(token),
    );
    if (!isPathTest && !mightHaveFramework) continue;

    const sourceFile = ts.createSourceFile(
      file.path,
      file.content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(file.path),
    );

    const bindings = new Map<string, Binding>();
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const framework = FRAMEWORK_MODULES.get(statement.moduleSpecifier.text);
      if (framework === undefined) continue;
      const clause = statement.importClause;
      if (clause === undefined) continue;
      const moduleName = statement.moduleSpecifier.text;
      if (clause.name !== undefined) {
        bindings.set(clause.name.text, { framework, moduleName, kind: "default" });
      }
      if (clause.namedBindings !== undefined) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.set(clause.namedBindings.name.text, {
            framework,
            moduleName,
            kind: "namespace",
          });
        } else {
          for (const element of clause.namedBindings.elements) {
            bindings.set(element.name.text, {
              framework,
              moduleName,
              kind: "named",
              importedName: element.propertyName?.text ?? element.name.text,
            });
          }
        }
      }
    }

    const frameworkReasons: string[] = [];
    let framework: TestFramework | undefined;
    const declarations: string[] = [];

    const recordCall = (binding: Binding, callName: string, node: ts.CallExpression): void => {
      if (framework === undefined) framework = binding.framework;
      const reason = `import:${binding.moduleName}+call:${callName}`;
      if (!frameworkReasons.includes(reason)) frameworkReasons.push(reason);
      const first = node.arguments[0];
      if (
        first !== undefined &&
        (ts.isStringLiteralLike(first) || ts.isNoSubstitutionTemplateLiteral(first))
      ) {
        const name = first.text.slice(0, MAX_DECLARATION_LENGTH);
        if (declarations.length < MAX_DECLARATIONS && !declarations.includes(name)) {
          declarations.push(name);
        }
      }
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr)) {
          const binding = bindings.get(expr.text);
          if (binding !== undefined) {
            if (binding.kind === "named" && binding.importedName !== undefined &&
                DECLARATION_NAMES.has(binding.importedName)) {
              recordCall(binding, binding.importedName, node);
            } else if (binding.kind === "default") {
              recordCall(binding, expr.text, node);
            }
          }
        } else if (
          ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression)
        ) {
          const binding = bindings.get(expr.expression.text);
          if (
            binding !== undefined &&
            (binding.kind === "namespace" || binding.kind === "default") &&
            DECLARATION_NAMES.has(expr.name.text)
          ) {
            recordCall(binding, expr.name.text, node);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    if (bindings.size > 0) visit(sourceFile);

    if (!isPathTest && framework === undefined) continue;
    results.push({
      fileId: `file:${file.path}`,
      path: file.path,
      framework: framework ?? "unknown",
      detectionReasons: [...reasons, ...frameworkReasons],
      declarations,
    });
  }

  results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return results;
}

