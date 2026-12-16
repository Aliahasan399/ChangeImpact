#!/usr/bin/env node
/* global process */
/**
 * Clean-room install smoke: installs the packed CLI closure tarballs with
 * npm into an empty temporary project (no workspace node_modules, no pnpm
 * links), then runs the installed `changeimpact` bin end-to-end.
 *
 * Usage: node scripts/release/smoke-install-cli.mjs [tarballDir] [--keep]
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLI_CLOSURE,
  PRIVATE_SERVER_PACKAGES,
  RELEASE_VERSION,
  tarballFileName,
} from "./cli-closure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliArgs = process.argv.slice(2);
const keep = cliArgs.includes("--keep");
const positionalArgs = cliArgs.filter((arg) => !arg.startsWith("--"));
const tarDir = path.resolve(root, positionalArgs[0] ?? "release-artifacts/cli");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 300_000,
    ...options,
  });
  if (result.error !== undefined) {
    throw new Error(`${command} could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${String(result.status)}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
    );
  }
  return result.stdout ?? "";
}

function quoteForCmd(value) {
  return /[\s"&|<>^()]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function windowsShell(commandLine, cwd, env) {
  return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", commandLine], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
}

function cli(args, cwd) {
  if (process.platform === "win32") {
    const bin = path.join("node_modules", ".bin", "changeimpact.cmd");
    const commandLine = [bin, ...args].map(quoteForCmd).join(" ");
    const result = windowsShell(commandLine, cwd, process.env);
    if (result.error !== undefined) {
      throw new Error(`changeimpact could not start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `changeimpact ${args.join(" ")} exited ${String(result.status)}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
      );
    }
    return result.stdout ?? "";
  }
  return run(path.join("node_modules", ".bin", "changeimpact"), args, { cwd });
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "changeimpact-clean-install-"));
try {
  mkdirSync(path.join(tempRoot, "tarballs"), { recursive: true });
  writeFileSync(
    path.join(tempRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "changeimpact-clean-install-smoke",
        version: "1.0.0",
        private: true,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const tarballArgs = [];
  for (const entry of CLI_CLOSURE) {
    const fileName = tarballFileName(entry.name);
    const source = path.join(tarDir, fileName);
    if (!existsSync(source)) {
      throw new Error(`missing tarball ${fileName} in ${tarDir}`);
    }
    cpSync(source, path.join(tempRoot, "tarballs", fileName));
    tarballArgs.push(`./tarballs/${fileName}`);
  }

  const installStarted = Date.now();
  const npmArgs = [
    "install",
    "--no-audit",
    "--no-fund",
    "--no-package-lock",
    "--loglevel=error",
    ...tarballArgs,
  ];
  const npmEnv = {
    ...process.env,
    npm_config_update_notifier: "false",
    TURBO_TELEMETRY_DISABLED: "1",
  };
  if (process.platform === "win32") {
    const result = windowsShell(
      ["npm", ...npmArgs].map(quoteForCmd).join(" "),
      tempRoot,
      npmEnv,
    );
    if (result.error !== undefined) {
      throw new Error(`npm could not start: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `npm install exited ${String(result.status)}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
      );
    }
  } else {
    run("npm", npmArgs, { cwd: tempRoot, env: npmEnv });
  }
  const installMs = Date.now() - installStarted;

  // Ensure no private server package leaked into the temp install.
  for (const privateName of PRIVATE_SERVER_PACKAGES) {
    const leaked = path.join(tempRoot, "node_modules", ...privateName.split("/"));
    if (existsSync(leaked)) {
      throw new Error(`private package installed unexpectedly: ${privateName}`);
    }
  }

  const version = cli(["--version"], tempRoot).trim();
  if (version !== RELEASE_VERSION) {
    throw new Error(`installed changeimpact --version printed "${version}", expected ${RELEASE_VERSION}`);
  }
  const help = cli(["--help"], tempRoot);
  if (!help.includes("analyze") || !help.includes("changes")) {
    throw new Error("installed changeimpact --help is missing expected commands");
  }

  // A tiny standalone TypeScript repository (no workspace dependency).
  const sample = path.join(tempRoot, "sample");
  mkdirSync(path.join(sample, "src"), { recursive: true });
  writeFileSync(
    path.join(sample, "tsconfig.json"),
    `${JSON.stringify({ compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext" }, include: ["src"] }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(sample, "src", "a.ts"),
    "export function double(value: number): number {\n  return value * 2;\n}\n",
    "utf8",
  );
  writeFileSync(
    path.join(sample, "src", "b.ts"),
    'import { double } from "./a.js";\n\nexport function quadruple(value: number): number {\n  return double(double(value));\n}\n',
    "utf8",
  );

  cli(["scan", sample, "--format", "json", "--out", "scan-a.json", "--no-network"], tempRoot);
  cli(["scan", sample, "--format", "json", "--out", "scan-b.json", "--no-network"], tempRoot);
  const scanA = readFileSync(path.join(tempRoot, "scan-a.json"));
  const scanB = readFileSync(path.join(tempRoot, "scan-b.json"));
  if (scanA.length === 0 || !scanA.equals(scanB)) {
    throw new Error("packaged CLI scan output is empty or non-deterministic");
  }
  const scanJson = JSON.parse(scanA.toString("utf8"));
  if (!Array.isArray(scanJson.files) || scanJson.files.length < 2) {
    throw new Error("packaged CLI scan report does not contain the sample files");
  }

  // Real git-backed analyze run through the installed package (engine + git-intel + report).
  // Git analysis is supported on Windows and Linux only (ADR-030 ABI gate);
  // macOS clean-install still verifies bin, deterministic scan, and Prisma runtime.
  let analyzeFindings: number | string;
  if (process.platform === "darwin") {
    analyzeFindings = "skipped-darwin-unsupported";
  } else {
    const repo = path.join(tempRoot, "repo");
    cpSync(sample, repo, { recursive: true });
    run("git", ["init", "-q"], { cwd: repo });
    run("git", ["add", "."], { cwd: repo });
    run("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "commit", "-q", "-m", "base"], {
      cwd: repo,
    });
    writeFileSync(
      path.join(repo, "src", "a.ts"),
      "export function double(value: number): number {\n  return value + value;\n}\n\nexport function unused(): number {\n  return 1;\n}\n",
      "utf8",
    );
    cli(
      ["analyze", repo, "--base", "HEAD", "--worktree", "--format", "json", "--out", "impact.json", "--no-network"],
      tempRoot,
    );
    const impact = JSON.parse(readFileSync(path.join(tempRoot, "impact.json"), "utf8"));
    if (!Array.isArray(impact.findings) || impact.findings.length === 0) {
      throw new Error("packaged CLI analyze report contains no findings for the changed symbol");
    }
    analyzeFindings = impact.findings.length;
  }

  // Exercise the dynamic PostgreSQL import shipped inside @changeimpact/postgres-store.
  const dynamicImport = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "const m = await import('@changeimpact/postgres-store'); if (typeof m.PostgresServerStore !== 'function') process.exit(2); console.log('postgres-store-import-ok');",
    ],
    { cwd: tempRoot },
  ).trim();
  if (dynamicImport !== "postgres-store-import-ok") {
    throw new Error(`dynamic PostgreSQL store import failed: ${dynamicImport}`);
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        cleanInstall: "ok",
        version,
        installMs,
        scanBytes: scanA.length,
        scanFiles: scanJson.files.length,
        analyzeFindings,
        postgresStoreImport: "ok",
        privatePackagesAbsent: true,
      },
      null,
      2,
    )}\n`,
  );
} catch (error) {
  process.stderr.write(
    `smoke-install-cli: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
} finally {
  if (!keep) {
    rmSync(tempRoot, { recursive: true, force: true });
  } else {
    process.stderr.write(`smoke-install-cli: kept temp directory ${tempRoot}\n`);
  }
}
