import path from "node:path";

/**
 * TypeScript normalizes backslashes to forward slashes in compiler-facing
 * paths. On POSIX a file name may legitimately contain a literal backslash,
 * so the analyzer must use this form for compiler host lookups while keeping
 * the original POSIX path in reports.
 */
export function compilerPath(filePath: string): string {
  return path.resolve(filePath).replaceAll("\\", "/");
}
