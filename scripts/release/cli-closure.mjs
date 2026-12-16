import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const RELEASE_VERSION = "1.0.0";

/**
 * The complete npm publication closure for `@changeimpact/cli` (ADR-035 A13).
 * `@changeimpact/github`, the API/worker/web apps, and observability are
 * server-only and stay private. Order is dependency-first for readable logs
 * and release manifests; `pnpm publish -r` still computes its own order.
 */
export const CLI_CLOSURE = Object.freeze([
  Object.freeze({
    name: "@changeimpact/core",
    dir: "packages/core",
    requiredFiles: ["dist/index.js", "dist/api.js"],
  }),
  Object.freeze({
    name: "@changeimpact/repo-intel",
    dir: "packages/repo-intel",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/analyzer-ts",
    dir: "packages/analyzer-ts",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/git-intel",
    dir: "packages/git-intel",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/report",
    dir: "packages/report",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/engine",
    dir: "packages/engine",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/ai",
    dir: "packages/ai",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/server-store",
    dir: "packages/server-store",
    requiredFiles: ["dist/index.js"],
  }),
  Object.freeze({
    name: "@changeimpact/postgres-store",
    dir: "packages/postgres-store",
    requiredFiles: [
      "dist/index.js",
      "dist/generated/client/client.js",
      "dist/generated/client/internal/class.js",
    ],
  }),
  Object.freeze({
    name: "@changeimpact/cli",
    dir: "apps/cli",
    requiredFiles: ["dist/index.js", "README.md"],
  }),
]);

export const PRIVATE_SERVER_PACKAGES = Object.freeze([
  "@changeimpact/api",
  "@changeimpact/worker",
  "@changeimpact/web",
  "@changeimpact/github",
  "@changeimpact/observability",
]);

export function tarballFileName(name, version = RELEASE_VERSION) {
  return `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}
