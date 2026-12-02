import path from "node:path";

export const HARD_IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  "vendor",
  ".venv",
  "__pycache__",
]);

const HARD_IGNORED_FILES = new Set([
  ".gitignore",
  ".changeimpactignore",
  ".gitattributes",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".DS_Store",
]);

const SENSITIVE_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /^credentials.*\.json$/i,
  /^secrets.*\.json$/i,
  /\.tfstate$/i,
];

function platformName(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

export function isHardIgnoredDirectory(name: string): boolean {
  return HARD_IGNORED_DIRECTORIES.has(platformName(name));
}

export function isHardIgnoredFile(name: string): boolean {
  return (
    HARD_IGNORED_FILES.has(platformName(name)) ||
    SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(name))
  );
}

export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}
