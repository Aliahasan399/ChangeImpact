/**
 * Framework-evidence test detection (ADR-031 §1, P4-1): a file is a
 * candidate test when a path convention matches (`*.test.*`/`*.spec.*`,
 * `__tests__/`, `test/`, `tests/`) and/or a recognized framework import
 * (`vitest`, `jest`, `@jest/globals`, `mocha`, `node:test`, `playwright`)
 * is bound — via ESM import or `require()` — to an actual declaration
 * call (`test`/`it`/`describe`/`suite`/`context`, hooks, and modifier
 * chains such as `test.only()`, `test.each()()`), accessed through that
 * binding. Bare identifiers named `test`/`describe`/`it` without a
 * framework binding never count, and bindings shadowed by local
 * declarations are dropped. Syntactic only — no program/checker, no
 * execution. Path regexes mirror `@changeimpact/repo-intel`
 * classification case-insensitively (kept in sync by tests).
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

const DECLARATION_NAMES = new Set([
  "test",
  "it",
  "describe",
  "suite",
  "context",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
]);
const MODIFIER_NAMES = new Set([
  "only",
  "skip",
  "todo",
  "concurrent",
  "each",
  "fixme",
  "step",
  "use",
  "parallel",
]);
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
  if (/(^|\/)__tests__\//iu.test(path)) reasons.push("path:__tests__");
  if (/(^|\/)(test|tests)\//iu.test(path)) reasons.push("path:test-directory");
  return reasons;
}

interface Binding {
  readonly framework: TestFramework;
  readonly moduleName: string;
  /** Imported (exported) name, or undefined for default/namespace bindings. */
  readonly importedName?: string;
  readonly kind: "named" | "default" | "namespace";
}

function collectBindings(sourceFile: ts.SourceFile): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  const varShadowed = new Set<string>();
  const otherShadowed = new Set<string>();
  const requireDeclarators = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const framework = FRAMEWORK_MODULES.get(node.moduleSpecifier.text);
      const clause = node.importClause;
      if (framework !== undefined && clause !== undefined) {
        const moduleName = node.moduleSpecifier.text;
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
    }

    if (ts.isVariableDeclaration(node)) {
      const init = node.initializer;
      const requireModule = (
        expr: ts.Expression | undefined,
      ): { framework: TestFramework; moduleName: string } | undefined => {
        if (
          expr === undefined ||
          !ts.isCallExpression(expr) ||
          !ts.isIdentifier(expr.expression) ||
          expr.expression.text !== "require" ||
          expr.arguments.length !== 1
        ) {
          return undefined;
        }
        const arg = expr.arguments[0] as ts.Node;
        if (!ts.isStringLiteralLike(arg)) return undefined;
        const framework = FRAMEWORK_MODULES.get(arg.text);
        return framework === undefined ? undefined : { framework, moduleName: arg.text };
      };
      const directlyRequired = requireModule(init);
      if (directlyRequired !== undefined && ts.isIdentifier(node.name)) {
        bindings.set(node.name.text, { ...directlyRequired, kind: "default" });
        requireDeclarators.add(node.name.text);
      } else if (
        directlyRequired !== undefined &&
        ts.isObjectBindingPattern(node.name)
      ) {
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          bindings.set(element.name.text, {
            ...directlyRequired,
            kind: "named",
            importedName:
              element.propertyName !== undefined &&
              (ts.isIdentifier(element.propertyName) ||
                ts.isStringLiteral(element.propertyName))
                ? element.propertyName.text
                : element.name.text,
          });
          requireDeclarators.add(element.name.text);
        }
      } else if (
        init !== undefined &&
        ts.isPropertyAccessExpression(init) &&
        ts.isIdentifier(node.name)
      ) {
        const required = requireModule(init.expression);
        if (required !== undefined) {
          bindings.set(node.name.text, {
            ...required,
            kind: "named",
            importedName: init.name.text,
          });
          requireDeclarators.add(node.name.text);
        }
      }
    }

    // Shadow tracking (order-independent, two-pass by construction):
    // variable declarations go to varShadowed, parameters/functions/
    // classes to otherShadowed. A binding is dropped when shadowed by
    // any non-variable declaration, or by a variable declaration that is
    // not its own framework require() declarator. Precision over recall.
    const collectNames = (name: ts.BindingName, into: Set<string>): void => {
      if (ts.isIdentifier(name)) {
        into.add(name.text);
        return;
      }
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) collectNames(element.name, into);
      }
    };
    if (ts.isVariableDeclaration(node)) {
      collectNames(node.name, varShadowed);
    }
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      if (node.name !== undefined) otherShadowed.add(node.name.text);
    }
    if (ts.isParameter(node)) {
      collectNames(node.name, otherShadowed);
    }

    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  for (const name of otherShadowed) bindings.delete(name);
  for (const name of varShadowed) {
    if (!requireDeclarators.has(name)) bindings.delete(name);
  }
  return bindings;
}

interface ResolvedCall {
  readonly binding: Binding;
  readonly callName: string;
}

function chainSegments(expr: ts.Expression): { root: ts.Identifier; segments: string[] } | undefined {
  const segments: string[] = [];
  let current: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(current)) {
    segments.unshift(current.name.text);
    current = current.expression;
  }
  return ts.isIdentifier(current) ? { root: current, segments } : undefined;
}

function resolveDeclarationCall(
  expr: ts.Expression,
  bindings: ReadonlyMap<string, Binding>,
): ResolvedCall | undefined {
  // Unwrap call-of-call: test.each([...])("name")
  if (ts.isCallExpression(expr)) {
    return resolveDeclarationCall(expr.expression, bindings);
  }
  const chain = chainSegments(expr);
  if (chain === undefined) return undefined;
  const binding = bindings.get(chain.root.text);
  if (binding === undefined) return undefined;

  if (chain.segments.length === 0) {
    if (binding.kind === "named") {
      return binding.importedName !== undefined && DECLARATION_NAMES.has(binding.importedName)
        ? { binding, callName: binding.importedName }
        : undefined;
    }
    // Direct default call: node:test and @playwright/test defaults are
    // callable test functions (vitest/jest/mocha defaults are not).
    return binding.kind === "default" &&
      (binding.framework === "node-test" || binding.framework === "playwright")
      ? { binding, callName: chain.root.text }
      : undefined;
  }

  const firstDecl = chain.segments.find((s) => DECLARATION_NAMES.has(s));
  if (firstDecl !== undefined) {
    // The declaration segment must be the first, or preceded only by a
    // modifier on a namespace/default root (e.g. test.only on namespace).
    const idx = chain.segments.indexOf(firstDecl);
    const rootIsDeclBinding =
      binding.kind === "named" &&
      binding.importedName !== undefined &&
      DECLARATION_NAMES.has(binding.importedName);
    if (idx === 0 || rootIsDeclBinding || MODIFIER_NAMES.has(chain.segments[0] as string)) {
      return { binding, callName: firstDecl };
    }
  }
  if (
    binding.kind === "named" &&
    binding.importedName !== undefined &&
    DECLARATION_NAMES.has(binding.importedName) &&
    MODIFIER_NAMES.has(chain.segments[0] as string)
  ) {
    return { binding, callName: binding.importedName };
  }
  return undefined;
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
    const bindings = collectBindings(sourceFile);

    const frameworkReasons: string[] = [];
    let framework: TestFramework | undefined;
    const declarations: string[] = [];

    const recordCall = (
      resolved: ResolvedCall,
      nameArg: string | undefined,
    ): void => {
      if (framework === undefined) framework = resolved.binding.framework;
      const reason = `import:${resolved.binding.moduleName}+call:${resolved.callName}`;
      if (!frameworkReasons.includes(reason)) frameworkReasons.push(reason);
      if (nameArg !== undefined) {
        const name = [...nameArg].slice(0, MAX_DECLARATION_LENGTH).join("");
        if (declarations.length < MAX_DECLARATIONS && !declarations.includes(name)) {
          declarations.push(name);
        }
      }
    };

    const firstStringArg = (args: readonly ts.Expression[]): string | undefined => {
      const first = args[0];
      return first !== undefined && ts.isStringLiteralLike(first) ? first.text : undefined;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const resolved = resolveDeclarationCall(node.expression, bindings);
        if (resolved !== undefined) {
          recordCall(resolved, firstStringArg(node.arguments));
        }
      } else if (ts.isTaggedTemplateExpression(node)) {
        const resolved = resolveDeclarationCall(node.tag, bindings);
        if (resolved !== undefined) {
          recordCall(
            resolved,
            ts.isNoSubstitutionTemplateLiteral(node.template)
              ? node.template.text
              : node.template.head.text,
          );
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
