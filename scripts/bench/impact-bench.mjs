/* global process, console, performance */
/**
 * Impact benchmark (M3-4, non-blocking): generates a synthetic layered
 * repository (each file imports the previous), changes the root file, and
 * times a full `runChangeAnalysis` (virtual scans + dual analysis +
 * impact traversal). Usage:
 *   node scripts/bench/impact-bench.mjs [--files 1000] [--keep-dir <path>]
 * Acceptance target (roadmap Phase 3): 1k files < 60s on the measurement
 * host; 5k files are measured and recorded, not gated.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runChangeAnalysis } from "../../packages/engine/dist/index.js";

const args = process.argv.slice(2);
const filesArg = args.indexOf("--files");
const fileCount = filesArg >= 0 ? Number(args[filesArg + 1]) : 1000;
const keepArg = args.indexOf("--keep-dir");
if (!Number.isSafeInteger(fileCount) || fileCount < 2) {
  console.error("--files must be an integer >= 2");
  process.exit(2);
}

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.com",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.com",
  GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
};
function git(cwd, ...gitArgs) {
  const r = spawnSync("git", gitArgs, { cwd, shell: false, encoding: "utf8", env: ENV });
  if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const dir =
  keepArg >= 0
    ? path.resolve(args[keepArg + 1])
    : mkdtempSync(path.join(os.tmpdir(), "changeimpact-bench-"));
mkdirSync(path.join(dir, "src"), { recursive: true });
git(dir, "init", "-q");
git(dir, "config", "user.email", "bench@example.com");
git(dir, "config", "user.name", "Bench");

const name = (i) => `f${String(i).padStart(4, "0")}`;
for (let i = 0; i < fileCount; i += 1) {
  const body =
    i === 0
      ? "export function f0(): number {\n  return 1;\n}\n"
      : `import { ${name(i - 1)} } from "./${name(i - 1)}.js";\n\nexport function ${name(i)}(): number {\n  return ${name(i - 1)}() + 1;\n}\n`;
  writeFileSync(path.join(dir, "src", `${name(i)}.ts`), body);
}
git(dir, "add", "-A");
git(dir, "commit", "-qm", "base");
const base = git(dir, "rev-parse", "HEAD");
writeFileSync(
  path.join(dir, "src", "f0000.ts"),
  "export function f0(): number {\n  return 2;\n}\n",
);
git(dir, "add", "-A");
git(dir, "commit", "-qm", "head");
const head = git(dir, "rev-parse", "HEAD");

const start = performance.now();
const result = await runChangeAnalysis({ root: dir, base, head, comparison: "direct" });
const seconds = (performance.now() - start) / 1000;

console.log(
  JSON.stringify(
    {
      files: fileCount,
      seconds: Math.round(seconds * 100) / 100,
      findingCount: result.impact.findings.length,
      visitedNodes: result.impact.stats.visitedNodes,
      partial: result.impact.stats.partial,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    },
    null,
    2,
  ),
);

if (keepArg < 0) {
  rmSync(dir, { recursive: true, force: true });
} else {
  console.error(`kept benchmark repo at ${dir}`);
}
