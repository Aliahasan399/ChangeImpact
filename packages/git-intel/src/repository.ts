import {
  ChangeImpactError,
  canonicalHash,
  isChangeImpactError,
  repositoryIdentityId,
  snapshotId,
  toPosixPath,
  treeDigest,
  type ErrorCode,
  type GitConfig,
  type GitMode,
  type GitTreeEntry,
  type RepositoryIdentity,
  type Snapshot,
} from "@changeimpact/core";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  catFileBlobArgs,
  catFileSizeArgs,
  catFileTypeArgs,
  forEachRefNameArgs,
  GitRunner,
  lsTreeArgs,
  mergeBaseArgs,
  revParseCommitArgs,
  revParseTreeArgs,
  showObjectFormatArgs,
  statusArgs,
  validateOid,
  validateRef,
  versionArgs,
  type GitRunnerOptions,
} from "./exec.js";
import { encodeRawPath } from "./raw-path.js";

// The OID validator lives in exec.ts; this alias keeps call sites readable.
function checkedOid(value: string): string {
  return validateOid(value);
}

export function normalizeGitVersion(raw: string): string {
  const match = /(\d+\.\d+\.\d+)/u.exec(raw);
  if (match === null) {
    throw new ChangeImpactError("E_GIT", "Unrecognized Git version output.");
  }
  return match[1] as string;
}

export function repositoryRootDigest(root: string): string {
  const normalized = toPosixPath(path.resolve(root)).replace(/\/+$/u, "");
  const stable =
    process.platform === "win32"
      ? normalized.replace(/^([A-Za-z]):/u, (_all, drive: string) => `${drive.toLowerCase()}:`)
      : normalized;
  return canonicalHash("changeimpact.repository-root.v1", [stable]);
}

/**
 * Repository identity is **location-specific**, and that is intentional.
 *
 * `rootDigest` is a one-way hash of the resolved absolute repository path, so
 * the same repository checked out at two different locations has two different
 * repository IDs. `repositoryId` is recorded on every `Snapshot` and is used to
 * associate snapshots with a checkout; it is not part of snapshot identity.
 *
 * The two identities are deliberately separate:
 * - `repositoryId` (location) answers "which checkout produced this?".
 * - `treeDigest` / `snapshotId` (content) answer "what was analysed?" and are
 *   identical for the same content in any clone, as ADR-025 requires.
 *
 * A location-independent repository identity would need a remote URL hash
 * (`remoteUrlHash`), which is not resolved yet. ADR-023 assigns that to
 * `git-intel`, but the current Phase 2.2 scope covers local repositories only.
 */
export function resolveRepositoryIdentity(root: string): RepositoryIdentity {
  const rootDigest = repositoryRootDigest(root);
  return {
    id: repositoryIdentityId("local", rootDigest),
    provider: "local",
    rootDigest,
  };
}

function mapMode(mode: string): GitMode {
  switch (mode) {
    case "100644":
      return "file";
    case "100755":
      return "executable";
    case "120000":
      return "symlink";
    case "160000":
      return "submodule";
    default:
      return "unknown";
  }
}

export interface RepositoryInfo {
  root: string;
  gitDir: string;
  objectFormat: "sha1";
  gitVersion: string;
  identity: RepositoryIdentity;
}

interface RepositoryLayout {
  root: string;
  gitDir: string;
}

/** Discover a regular .git directory without invoking Git first. */
export async function discoverRepositoryLayout(start: string): Promise<RepositoryLayout> {
  const absoluteStart = path.resolve(start);
  let current: string;
  try {
    const stat = await fs.stat(absoluteStart);
    if (!stat.isDirectory()) {
      throw new ChangeImpactError("E_REPO_NOT_FOUND", "Repository root is not a directory.");
    }
    current = absoluteStart;
  } catch (error) {
    if (error instanceof ChangeImpactError) throw error;
    throw new ChangeImpactError("E_REPO_NOT_FOUND", "Repository root does not exist.");
  }

  while (true) {
    const candidate = path.join(current, ".git");
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new ChangeImpactError(
          "E_GIT_UNSUPPORTED",
          "Git metadata reparse points are unsupported.",
        );
      }
      if (stat.isFile()) {
        throw new ChangeImpactError(
          "E_GIT_UNSUPPORTED",
          "Linked worktrees and submodule working directories are unsupported.",
        );
      }
      if (!stat.isDirectory()) {
        throw new ChangeImpactError("E_REPO_INVALID", "Malformed .git metadata path.");
      }
      return { root: current, gitDir: candidate };
    } catch (error) {
      if (error instanceof ChangeImpactError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ChangeImpactError("E_REPO_INVALID", "Unable to inspect Git metadata.");
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      throw new ChangeImpactError("E_REPO_NOT_FOUND", "No Git repository was found.");
    }
    current = parent;
  }
}

export class GitRepository {
  readonly runner: GitRunner;
  readonly root: string;
  readonly gitDir: string;
  readonly objectFormat: "sha1";
  readonly gitVersion: string;
  readonly identity: RepositoryIdentity;

  constructor(info: RepositoryInfo, options: GitRunnerOptions = {}) {
    // Defence in depth: `open()` detects the object format, but the constructor
    // refuses to build a repository around an unsupported one, so no caller can
    // construct a repository that claims SHA-1 while the Git objects are SHA-256.
    if (info.objectFormat !== "sha1") {
      throw new ChangeImpactError(
        "E_GIT_UNSUPPORTED",
        `Unsupported Git object format: ${info.objectFormat}`,
        { objectFormat: info.objectFormat },
      );
    }
    this.root = info.root;
    this.gitDir = info.gitDir;
    this.objectFormat = info.objectFormat;
    this.gitVersion = info.gitVersion;
    this.identity = info.identity;
    this.runner = new GitRunner(info.root, { ...options, gitDir: info.gitDir });
  }

  /**
 * Open a repository through the single validated boundary.
 *
 * This is the only sanctioned entry point for repository-level work. It
 * discovers the working root, resolves the Git directory, detects the object
 * format (rejecting SHA-256 with `E_GIT_UNSUPPORTED`) and records the Git
 * version. `GitRepository`'s constructor independently refuses a non-`sha1`
 * `objectFormat`, so no caller can construct a repository that claims SHA-1
 * while the Git objects are SHA-256.
 */
static async open(root: string, options: GitRunnerOptions = {}): Promise<GitRepository> {
    const layout = await discoverRepositoryLayout(root);
    const probe = new GitRunner(layout.root, { ...options, gitDir: layout.gitDir });
    const rawFormat = (await probe.run(showObjectFormatArgs())).text.trim();
    if (rawFormat !== "sha1") {
      throw new ChangeImpactError(
        "E_GIT_UNSUPPORTED",
        `Unsupported Git object format: ${rawFormat === "" ? "unknown" : rawFormat}`,
        { objectFormat: rawFormat },
      );
    }
    const gitVersion = normalizeGitVersion((await probe.run(versionArgs())).text);
    const info: RepositoryInfo = {
      root: layout.root,
      gitDir: layout.gitDir,
      objectFormat: "sha1",
      gitVersion,
      identity: resolveRepositoryIdentity(layout.root),
    };
    return new GitRepository(info, options);
  }

  async resolveCommit(ref: string, missingCode?: ErrorCode): Promise<string> {
    try {
      const resolvedRef = await this.resolveReferenceName(ref);
      const result = await this.runner.run(revParseCommitArgs(resolvedRef));
      return checkedOid(result.text.trim());
    } catch (error) {
      if (
        missingCode !== undefined &&
        isChangeImpactError(error) &&
        error.code === "E_GIT" &&
        error.details.reason !== "ambiguous"
      ) {
        throw new ChangeImpactError(missingCode, `Reference not found: ${ref}`);
      }
      throw error;
    }
  }

  /**
   * Resolve only the reference forms this milestone supports:
   * - a full 40-hex commit OID;
   * - `HEAD`;
   * - an explicitly qualified `refs/heads/*`, `refs/tags/*` or `refs/remotes/*`;
   * - a short name that exists in exactly one of those three namespaces.
   *
   * Short names are never handed to Git's broader DWIM resolution, so a name
   * that only exists in another namespace (for example `refs/stash`) cannot
   * silently select it.
   */
  private async resolveReferenceName(ref: string): Promise<string> {
    const validated = validateRef(ref);
    if (/^[a-f0-9]{40}$/u.test(validated) || validated === "HEAD") {
      return validated;
    }
    if (validated.startsWith("refs/")) {
      const supported = ["refs/heads/", "refs/tags/", "refs/remotes/"].some((prefix) =>
        validated.startsWith(prefix),
      );
      if (!supported) {
        throw new ChangeImpactError(
          "E_GIT",
          "Unsupported Git reference namespace.",
        );
      }
      return validated;
    }

    const refsText = (await this.runner.run(forEachRefNameArgs())).text;
    const available = refsText.split(/\r?\n/u).filter((name) => name !== "");
    const candidates = [
      `refs/heads/${validated}`,
      `refs/tags/${validated}`,
      `refs/remotes/${validated}`,
    ].filter((name) => available.includes(name));
    if (candidates.length > 1) {
      throw new ChangeImpactError("E_GIT", "Reference name is ambiguous.", {
        reason: "ambiguous",
      });
    }
    if (candidates.length === 0) {
      throw new ChangeImpactError("E_GIT", `Reference not found: ${validated}`);
    }
    return candidates[0] as string;
  }

  async resolveTree(commitOid: string): Promise<string> {
    const result = await this.runner.run(revParseTreeArgs(checkedOid(commitOid)));
    return checkedOid(result.text.trim());
  }

  async resolveMergeBase(baseOid: string, headOid: string): Promise<string> {
    try {
      const result = await this.runner.run(
        mergeBaseArgs(checkedOid(baseOid), checkedOid(headOid)),
      );
      return checkedOid(result.text.trim());
    } catch (error) {
      if (isChangeImpactError(error) && error.code === "E_GIT") {
        throw new ChangeImpactError(
          "E_GIT_MERGE_BASE_NOT_FOUND",
          "No merge base exists between the requested commits.",
        );
      }
      throw error;
    }
  }

  /**
   * Enumerate a recursive tree.
   *
   * Resource boundary: enumeration is bounded by `GitConfig.maxOutputBytes`,
   * which caps the raw `ls-tree -r -z --long` stream at the runner. There is no
   * separate tree-entry-count contract in this milestone — introducing one
   * would be a new public configuration decision. The byte cap bounds memory to
   * roughly one million small entries at the default 64 MiB; a dedicated entry
   * cap is deferred pending that architecture decision.
   */
  async readTree(treeOid: string, config: GitConfig): Promise<GitTreeEntry[]> {
    const result = await this.runner.run(lsTreeArgs(checkedOid(treeOid)));
    const text = result.stdout.toString("latin1");
    const records = text.split("\u0000");
    const entries: GitTreeEntry[] = [];

    for (const record of records) {
      if (record === "") {
        continue;
      }
      const tab = record.indexOf("\t");
      if (tab < 0) {
        throw new ChangeImpactError("E_REPO_INVALID", "Malformed ls-tree record.");
      }
      const header = record.slice(0, tab);
      const rawPath = Buffer.from(record.slice(tab + 1), "latin1");
      const fields = header.split(" ");
      if (fields.length < 3) {
        throw new ChangeImpactError("E_REPO_INVALID", "Malformed ls-tree header.");
      }
      const mode = fields[0] as string;
      const type = fields[1] as string;
      const objectRef = fields[2] as string;
      const sizeText = fields[3];
      const size = sizeText !== undefined && /^\d+$/u.test(sizeText) ? Number(sizeText) : 0;
      if (type === "blob") {
        checkedOid(objectRef);
      } else if (type === "commit") {
        checkedOid(objectRef);
        if (mode !== "160000") {
          throw new ChangeImpactError("E_REPO_INVALID", "Unexpected commit object in tree.");
        }
      } else {
        throw new ChangeImpactError("E_REPO_INVALID", "Unexpected object type in recursive tree.");
      }
      const blobOid = type === "blob" ? objectRef : undefined;
      entries.push({
        path: encodeRawPath(rawPath, config.rawPathBytes),
        objectRef,
        mode: mapMode(mode),
        size,
        ...(blobOid === undefined ? {} : { blobOid }),
      });
    }

    entries.sort((left, right) =>
      Buffer.compare(
        Buffer.from(left.path.rawBase64, "base64"),
        Buffer.from(right.path.rawBase64, "base64"),
      ),
    );
    return entries;
  }

  async readBlobMetadata(oid: string): Promise<{ type: string; size: number }> {
    const validated = checkedOid(oid);
    const type = (await this.runner.run(catFileTypeArgs(validated))).text.trim();
    if (type !== "blob") {
      throw new ChangeImpactError(
        "E_GIT_UNSUPPORTED",
        `Object ${validated} is not a blob.`,
      );
    }
    const sizeText = (await this.runner.run(catFileSizeArgs(validated))).text.trim();
    if (!/^\d+$/u.test(sizeText)) {
      throw new ChangeImpactError("E_REPO_INVALID", "Malformed blob size.");
    }
    return { type, size: Number(sizeText) };
  }

  async readBlob(oid: string, config: GitConfig): Promise<Buffer> {
    const validated = checkedOid(oid);
    const cap = Math.min(config.maxBlobBytes, config.maxOutputBytes);
    const result = await this.runner.run(catFileBlobArgs(validated), cap);
    if (result.stdout.length > config.maxBlobBytes) {
      throw new ChangeImpactError(
        "E_LIMIT_EXCEEDED",
        `Blob exceeds the configured cap of ${String(config.maxBlobBytes)} bytes.`,
      );
    }
    return result.stdout;
  }

  async readStatus(
    includeUntracked: boolean,
  ): Promise<{ dirty: boolean; entries: Array<{ code: string; path: string }> }> {
    const result = await this.runner.run(statusArgs(includeUntracked));
    const records = result.stdout.toString("latin1").split("\u0000");
    const entries: Array<{ code: string; path: string }> = [];
    const unmerged = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
    let index = 0;
    while (index < records.length) {
      const record = records[index];
      index += 1;
      if (record === undefined || record === "") {
        continue;
      }
      const code = record.slice(0, 2);
      const entryPath = record.slice(3);
      if (unmerged.has(code)) {
        throw new ChangeImpactError(
          "E_GIT_UNMERGED",
          "Repository has unmerged index entries.",
          { path: entryPath },
        );
      }
      entries.push({ code, path: entryPath });
      if (code.includes("R") || code.includes("C")) {
        index += 1;
      }
    }
    return { dirty: entries.length > 0, entries };
  }

  async buildCommitSnapshot(
    commitOid: string,
    config: GitConfig,
  ): Promise<Snapshot> {
    const validated = checkedOid(commitOid);
    const treeOid = await this.resolveTree(validated);
    const tree = await this.readTree(treeOid, config);
    const digest = treeDigest(
      tree.map((entry) => ({
        rawPathBase64: entry.path.rawBase64,
        rawDigest: entry.path.rawDigest,
        mode: entry.mode,
        objectRef: entry.objectRef,
        size: entry.size,
      })),
    );
    return {
      id: snapshotId({
        kind: "commit",
        commitSha: validated,
        dirty: false,
        includeUntracked: false,
        treeDigest: digest,
      }),
      repositoryId: this.identity.id,
      kind: "commit",
      commitSha: validated,
      dirty: false,
      includeUntracked: false,
      treeDigest: digest,
      tree,
      gaps: [],
    };
  }
}
