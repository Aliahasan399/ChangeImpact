import path from "node:path";
import { ChangeImpactError, type ScanManifest, type ScannedFile } from "@changeimpact/core";


export interface PreparedManifestFile {
  file: ScannedFile;
  absolute: string;
}

export function normalizeManifestPath(fileName: string): string {
  return path.posix.normalize(fileName.replaceAll("\\", "/"));
}

export function canonicalPathKey(fileName: string): string {
  const normalized = normalizeManifestPath(fileName);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function invalidManifestPath(file: ScannedFile, reason: string): ChangeImpactError {
  return new ChangeImpactError(
    "E_PATH_ESCAPE",
    `Manifest contains an invalid path: ${JSON.stringify(file.path)} (${reason})`,
    { path: file.path, reason },
  );
}

function validateWindowsSegment(segment: string, file: ScannedFile): void {
  if (/[<>:"|?*]/.test(segment)) {
    throw invalidManifestPath(file, "invalid Windows filename character");
  }
  if (/[. ]$/.test(segment)) {
    throw invalidManifestPath(file, "Windows filenames may not end with a dot or space");
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) {
    throw invalidManifestPath(file, "reserved Windows device name");
  }
  for (const character of segment) {
    if ((character.codePointAt(0) ?? 0) < 0x20) {
      throw invalidManifestPath(file, "control character in filename");
    }
  }
}

function validateManifestFile(
  file: ScannedFile,
  root: string,
): PreparedManifestFile {
  const rawPath = file.path;
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw invalidManifestPath(file, "path must be a non-empty string");
  }
  if (rawPath.includes("\0")) {
    throw invalidManifestPath(file, "NUL in path");
  }
  // TypeScript normalizes backslashes to forward slashes. POSIX filenames can
  // contain backslashes, but they cannot be represented distinctly in a path
  // that the compiler will resolve, so all validation is done on the same
  // slash-normalized form used by the analyzer.
  const slashPath = rawPath.replaceAll("\\", "/");
  if (slashPath.startsWith("/")) {
    throw invalidManifestPath(file, "absolute path");
  }
  if (process.platform === "win32") {
    if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith("\\")) {
      throw invalidManifestPath(file, "absolute, drive, or UNC path");
    }
    if (rawPath.includes("\\")) {
      throw invalidManifestPath(file, "backslash is not allowed in manifest paths");
    }
  }

  const segments = slashPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      throw invalidManifestPath(file, "empty path segment");
    }
    if (segment === "." || segment === "..") {
      throw invalidManifestPath(file, "dot path segment");
    }
    if (process.platform === "win32") {
      validateWindowsSegment(segment, file);
    }
  }

  const absolute = path.posix.join(root, slashPath);
  const relative = path.posix.relative(root, absolute);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith("../") ||
    path.posix.isAbsolute(relative)
  ) {
    throw invalidManifestPath(file, "path escapes the repository root");
  }

  return { file, absolute };
}

function compareKeys(
  left: { key: string },
  right: { key: string },
): number {
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

export function prepareManifestFiles(manifest: ScanManifest): PreparedManifestFile[] {
  const root = normalizeManifestPath(path.resolve(manifest.root));
  const seen = new Set<string>();
  const prepared: PreparedManifestFile[] = [];
  const keyed: Array<{ file: ScannedFile; key: string }> = [];

  for (const file of manifest.files) {
    const entry = validateManifestFile(file, root);
    const key = canonicalPathKey(entry.absolute);
    if (seen.has(key)) {
      throw invalidManifestPath(file, "duplicate path after platform canonicalization");
    }
    seen.add(key);
    prepared.push(entry);
    keyed.push({ file, key });
  }

  keyed.sort(compareKeys);
  for (let index = 1; index < keyed.length; index += 1) {
    const previous = keyed[index - 1]!;
    const current = keyed[index]!;
    if (current.key.startsWith(`${previous.key}/`)) {
      throw invalidManifestPath(
        current.file,
        "file path is a descendant of another manifest file",
      );
    }
  }

  return prepared;
}

export function assertManifestPaths(manifest: ScanManifest): void {
  prepareManifestFiles(manifest);
}
