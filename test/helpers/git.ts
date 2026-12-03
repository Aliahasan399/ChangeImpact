import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface GitFixtureOptions {
  objectFormat?: "sha1" | "sha256";
  files?: Record<string, string | Uint8Array>;
  config?: string;
  commit?: boolean;
}

function setupEnv(): NodeJS.ProcessEnv {
  const sandbox = path.join(os.tmpdir(), "changeimpact-git-fixture-home");
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "PATHEXT"]) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.HOME = sandbox;
  env.USERPROFILE = sandbox;
  env.XDG_CONFIG_HOME = sandbox;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** Trusted fixture setup only; never runs repository-controlled programs. */
export async function git(
  root: string,
  args: readonly string[],
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd: root,
        env: setupEnv(),
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`git ${args.join(" ")} failed: ${String(stderr)}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** Trusted fixture setup with stdin, used to fabricate index states. */
export async function gitWithInput(
  root: string,
  args: readonly string[],
  input: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd: root,
      env: setupEnv(),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git ${args.join(" ")} failed: ${Buffer.concat(stderr).toString("utf8")}`));
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8"));
    });
    child.stdin.end(input);
  });
}

export async function createGitFixture(
  options: GitFixtureOptions = {},
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "changeimpact-git-test-"));
  await mkdir(root, { recursive: true });
  const formatArgs = options.objectFormat === "sha256" ? ["--object-format=sha256"] : [];
  await git(root, ["init", "-q", ...formatArgs]);

  for (const [relativePath, content] of Object.entries(options.files ?? {})) {
    const absolute = path.join(root, ...relativePath.split("/").filter(Boolean));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
  if (options.config !== undefined && options.config !== "") {
    const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
    await writeFile(path.join(gitDir, "config"), options.config, "utf8");
  }
  if (options.commit !== false) {
    await git(root, ["add", "-A"]);
    await git(root, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-qm",
      "initial",
    ]);
  }
  return root;
}

export async function removeGitFixture(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

export async function gitAvailable(): Promise<boolean> {
  try {
    await git(process.cwd(), ["version"]);
    return true;
  } catch {
    return false;
  }
}

export async function sha256Supported(): Promise<boolean> {
  try {
    const root = await createGitFixture({ objectFormat: "sha256", commit: false });
    await removeGitFixture(root);
    return true;
  } catch {
    return false;
  }
}
