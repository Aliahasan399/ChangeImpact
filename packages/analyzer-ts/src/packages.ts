import path from "node:path";
import type { ScanManifest } from "@changeimpact/core";
import type { GapStore } from "./gaps.js";

interface PackageInfo {
  name: string;
  directory: string;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function collectPackages(
  manifest: ScanManifest,
  gaps: GapStore,
): PackageInfo[] {
  const packages: PackageInfo[] = [];

  for (const file of manifest.files) {
    if (path.posix.basename(file.path) !== "package.json") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(file.content);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "name" in parsed &&
        typeof parsed.name === "string" &&
        parsed.name.length > 0
      ) {
        packages.push({
          name: parsed.name,
          directory: path.dirname(path.resolve(manifest.root, file.path)),
        });
      }
    } catch {
      gaps.add(
        "package-json-error",
        "package.json could not be parsed as JSON.",
        file.path,
      );
    }
  }

  packages.sort((a, b) => b.directory.length - a.directory.length);
  return packages;
}

export function nearestPackageName(
  fileAbsolutePath: string,
  packages: PackageInfo[],
): string | undefined {
  for (const packageInfo of packages) {
    if (isInside(packageInfo.directory, fileAbsolutePath)) {
      return packageInfo.name;
    }
  }
  return undefined;
}
