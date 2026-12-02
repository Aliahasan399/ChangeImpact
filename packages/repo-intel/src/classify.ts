import type { FileRole, Language } from "@changeimpact/core";

export interface PathClassification {
  language: Language;
  role: FileRole;
  isTest: boolean;
}

const TEST_PATH = /(^|\/)(__tests__|tests?)\//i;
const TEST_FILE =
  /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/i;

const CONFIG_BASENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
]);

export function isConfigPath(relativePath: string): boolean {
  const basename = relativePath.split("/").at(-1) ?? "";
  return (
    CONFIG_BASENAMES.has(basename) ||
    /^tsconfig\..+\.json$/i.test(basename)
  );
}

export function isTestPath(relativePath: string): boolean {
  return TEST_PATH.test(relativePath) || TEST_FILE.test(relativePath);
}

export function classifyPath(
  relativePath: string,
): PathClassification | undefined {
  const lower = relativePath.toLowerCase();
  const config = isConfigPath(relativePath);

  if (config) {
    return { language: "json", role: "config", isTest: false };
  }

  let language: Language | undefined;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    language = "typescript";
  } else if (lower.endsWith(".tsx")) {
    language = "tsx";
  } else if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    language = "javascript";
  } else if (lower.endsWith(".jsx")) {
    language = "jsx";
  }

  if (language === undefined) {
    return undefined;
  }

  const isTest = isTestPath(relativePath);
  return {
    language,
    role: isTest ? "test" : "source",
    isTest,
  };
}
