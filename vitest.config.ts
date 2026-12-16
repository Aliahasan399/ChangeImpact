import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

function source(path: string): string {
  return fileURLToPath(new URL(path, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: {
      "@changeimpact/core/api": source("./packages/core/src/api.ts"),
      "@changeimpact/core": source("./packages/core/src/index.ts"),
      "@changeimpact/repo-intel": source("./packages/repo-intel/src/index.ts"),
      "@changeimpact/analyzer-ts": source("./packages/analyzer-ts/src/index.ts"),
      "@changeimpact/report": source("./packages/report/src/index.ts"),
      "@changeimpact/engine": source("./packages/engine/src/index.ts"),
      "@changeimpact/git-intel": source("./packages/git-intel/src/index.ts"),
      "@changeimpact/cli": source("./apps/cli/src/index.ts"),
      "@changeimpact/ai": source("./packages/ai/src/index.ts"),
      "@changeimpact/server-store": source(
        "./packages/server-store/src/index.ts",
      ),
      "@changeimpact/postgres-store": source(
        "./packages/postgres-store/src/index.ts",
      ),
      "@": source("./apps/web/src"),
    },
  },
  test: {
    environment: "node",
    include: [
      "packages/**/test/**/*.test.ts",
      "packages/**/test/**/*.test.tsx",
      "apps/**/test/**/*.test.ts",
      "apps/**/test/**/*.test.tsx",
      "integrations/**/test/**/*.test.ts",
      "test/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
      exclude: ["**/index.ts", "**/*.d.ts", "**/generated/**"],
    },
  },
});
