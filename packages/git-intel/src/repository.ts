import {
  ChangeImpactError,
  canonicalHash,
  isChangeImpactError,
  repositoryIdentityId,
  snapshotId,
  toPosixPath,
  treeDigest,
  type AnalysisGap,
  type CommitHistory,
  type CommitHistoryEntry,
  type ComparisonMode,
  type ErrorCode,
  type GitConfig,
  type GitMode,
  type GitTreeEntry,
  type RawPath,
  type RepositoryIdentity,
  type Snapshot,
} from "@changeimpact/core";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  catFileBatchArgs,
  catFileBlobArgs,
  logHistoryArgs,
  revParseParentArgs,
  revParseShallowArgs,
  catFileSizeArgs,
  catFileTypeArgs,
  hashObjectArgs,
  forEachRefNameArgs,
  GitRunner,
  lsTreeArgs,
  mergeBaseAllArgs,
  porcelainStatusArgs,
  rawDiffCommitArgs,
  rawDiffWorktreeArgs,
  revParseCommitArgs,
  revParseTreeArgs,
  showObjectFormatArgs,
  statusArgs,
  validateOid,
  validateRef,
  versionArgs,
  type GitRunnerOptions,
} from "./exec.js";
import { parsePorcelainStatus, type PorcelainParseResult } from "./porcelain.js";
import { decodeRawPathDisplay } from "./raw-path.js";
import {
  parseRawDiff,
  type RawDiffParseResult,
  type RawDiffSpan,
} from "./raw-diff.js";
import { rawPathFromBytes } from "./raw-path.js";

// The OID validator lives in exec.ts; this alias keeps call sites readable.
function checkedOid(value: string): string {
  return validateOid(value);
}

function compareBase64Bytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "base64"), Buffer.from(right, "base64"));
}

const HISTORY_RS = 0x1e;
const OID_HEADER = /^[0-9a-f]{40}$/u;

/**
 * Sequentially parse `--format=%x1e%H --raw -z` output: RS byte, 40-hex
 * header + NUL, optional LF, then count-based raw records (each record is
 * a `:mode mode oid oid status` header token NUL-terminated followed by
 * one path, or two for R/C-detected records — renames are disabled by
 * `--no-renames`, but the two-path form is still consumed correctly).
 * Path bytes are consumed by length regardless of content (a filename
 * containing RS/NUL-adjacent bytes cannot desync the scan). Any framing
 * mismatch is `E_GIT` (no partial history).
 */
function parseCommitHistory(stdout: Buffer, maxPathBytes: number): CommitHistoryEntry[] {
  const readToken = (from: number): { bytes: Buffer; next: number } => {
    const nul = stdout.indexOf(0, from);
    if (nul < 0) {
      throw new ChangeImpactError("E_GIT", "Truncated token in commit history.");
    }
    return { bytes: stdout.subarray(from, nul), next: nul + 1 };
  };

  const commits: CommitHistoryEntry[] = [];
  let offset = 0;
  let totalRecords = 0;
  while (offset < stdout.length) {
    if (stdout[offset] !== HISTORY_RS) {
      throw new ChangeImpactError("E_GIT", "Malformed commit history framing.");
    }
    offset += 1;
    const header = readToken(offset);
    offset = header.next;
    const oid = header.bytes.toString("ascii");
    if (!OID_HEADER.test(oid)) {
      throw new ChangeImpactError("E_GIT", "Malformed commit history OID.");
    }
    if (stdout[offset] === 0x0a) offset += 1;

    const paths: RawPath[] = [];
    const seenPaths = new Set<string>();
    while (offset < stdout.length && stdout[offset] !== HISTORY_RS) {
      totalRecords += 1;
      if (totalRecords > 1_000_000) {
        throw new ChangeImpactError("E_GIT", "Commit history record bound exceeded.");
      }
      const recordHeader = readToken(offset);
      offset = recordHeader.next;
      const text = recordHeader.bytes.toString("ascii");
      const fields = text.split(" ");
      const status = fields[4] ?? "";
      const validStatus =
        /^[AMDTUX]$/u.test(status) ||
        /^R(100|[1-9]?[0-9])$/u.test(status) ||
        /^C(100|[1-9]?[0-9])$/u.test(status);
      if (
        !text.startsWith(":") ||
        fields.length !== 5 ||
        !/^[0-9]{6}$/u.test((fields[0] as string).slice(1)) ||
        !/^[0-9]{6}$/u.test(fields[1] ?? "") ||
        !/^[0-9a-f]{40}$/u.test(fields[2] ?? "") ||
        !/^[0-9a-f]{40}$/u.test(fields[3] ?? "") ||
        !validStatus
      ) {
        throw new ChangeImpactError("E_GIT", "Malformed raw record in commit history.");
      }
      const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
      for (let i = 0; i < pathCount; i += 1) {
        const token = readToken(offset);
        offset = token.next;
        const rawPath = rawPathFromBytes(token.bytes, maxPathBytes);
        if (!seenPaths.has(rawPath.rawBase64)) {
          seenPaths.add(rawPath.rawBase64);
          paths.push(rawPath);
        }
      }
    }
    commits.push({ oid, paths });
  }
  return commits;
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

/** Stage 2 retrieval contracts: commit and worktree ranges are never interchangeable. */
export interface CommitDiffRange {
  readonly kind: "commit";
  readonly baseOid: string;
  readonly headOid: string;
}

export interface WorktreeDiffRange {
  readonly kind: "worktree";
  readonly baseOid: string;
  readonly head: "worktree";
}

export interface ComparisonSelection {
  readonly comparisonMode: ComparisonMode;
  readonly requestedBaseOid: string;
  readonly effectiveBaseOid: string;
  readonly mergeBaseOids: readonly string[];
}

export interface ComparisonMetadata extends ComparisonSelection {
  readonly headOid: string;
  readonly commitDiff: CommitDiffRange | null;
  readonly worktreeDiff: WorktreeDiffRange | null;
  readonly statusObservation: "independent";
  readonly observation: "non-atomic";
}

export interface RawDiffRetrieval {
  readonly records: RawDiffParseResult["records"];
  readonly gaps: readonly AnalysisGap[];
  readonly incomplete: boolean;
  readonly baseOid: string;
  readonly headOid: string;
  readonly comparison: "direct";
  /** Original raw-diff bytes; present only when spans were retained. */
  readonly bytes?: Buffer;
  /** Byte spans parallel to `records`; present only when spans were retained. */
  readonly spans?: readonly RawDiffSpan[];
}

export interface WorktreeDiffRetrieval {
  readonly records: RawDiffParseResult["records"];
  readonly gaps: readonly AnalysisGap[];
  readonly incomplete: boolean;
  readonly range: WorktreeDiffRange;
}

export interface PorcelainRetrieval {
  readonly records: PorcelainParseResult["records"];
  readonly gaps: readonly AnalysisGap[];
  readonly incomplete: boolean;
  readonly observation: "independent";
}

/** Pure helper: choose the effective base without ever guessing among bases. */
export function selectEffectiveBase(
  requestedBaseOid: string,
  mergeBaseOids: readonly string[],
  comparisonMode: ComparisonMode,
): string {
  const requested = checkedOid(requestedBaseOid);
  if (comparisonMode === "direct") return requested;
  const sorted = [...mergeBaseOids].map(checkedOid).sort();
  if (sorted.length === 0) {
    throw new ChangeImpactError("E_GIT_MERGE_BASE_NOT_FOUND", "No merge base exists.");
  }
  if (sorted.length > 1) {
    throw new ChangeImpactError(
      "E_GIT_MERGE_BASE_AMBIGUOUS",
      "Multiple best merge bases exist; select direct comparison explicitly.",
      { requestedBaseOid: requested, mergeBaseOids: sorted },
    );
  }
  return sorted[0] as string;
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
    const requested = checkedOid(baseOid);
    const head = checkedOid(headOid);
    const bases = await this.readMergeBases(requested, head);
    return selectEffectiveBase(requested, bases, "merge-base");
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
      // `ls-tree --long` right-aligns the size column with spaces, so
      // fields must split on whitespace runs (a bare " " split yields
      // empty fields and silently zeroes every blob size).
      const fields = header.trim().split(/\s+/u);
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
        path: rawPathFromBytes(rawPath, config.rawPathBytes),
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

  /**
   * Batched blob contents (M3-4): one streamed `cat-file --batch` process
   * per chunk replaces per-blob spawns. Requests are deduped by OID
   * (first-appearance order); every expected size must be a safe integer
   * ≤ `maxBlobBytes` (callers sentinel-filter oversize entries first).
   * Responses are identity-matched by OID, exact byte size, and the LF
   * terminator; chunking keeps each response under the runner output cap.
   */
  async readBlobContents(
    requests: readonly { readonly oid: string; readonly size: number }[],
    config: GitConfig,
  ): Promise<Map<string, Buffer>> {
    const distinct = new Map<string, number>();
    for (const request of requests) {
      const oid = checkedOid(request.oid);
      if (!Number.isSafeInteger(request.size) || request.size < 0) {
        throw new ChangeImpactError("E_USAGE", "Invalid expected blob size for batch read.");
      }
      if (request.size > config.maxBlobBytes) {
        throw new ChangeImpactError(
          "E_LIMIT_EXCEEDED",
          `Blob ${oid} size ${request.size} exceeds the configured cap of ${String(config.maxBlobBytes)} bytes.`,
        );
      }
      const existing = distinct.get(oid);
      if (existing !== undefined && existing !== request.size) {
        throw new ChangeImpactError("E_GIT", `Conflicting expected sizes for blob ${oid}.`);
      }
      distinct.set(oid, request.size);
    }
    const contents = new Map<string, Buffer>();
    if (distinct.size === 0) return contents;

    const maxBatch = 256;
    const budget = Math.min(
      32 * 1024 * 1024,
      config.maxOutputBytes - maxBatch * 128 - 4096,
    );
    let batch: [string, number][] = [];
    let batchBytes = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      await this.readBlobBatch(batch, contents);
      batch = [];
      batchBytes = 0;
    };
    for (const entry of distinct) {
      if (batch.length > 0 && (batch.length >= maxBatch || batchBytes + entry[1] > budget)) {
        await flush();
      }
      batch.push(entry);
      batchBytes += entry[1];
    }
    await flush();
    return contents;
  }

  private async readBlobBatch(
    batch: readonly [string, number][],
    out: Map<string, Buffer>,
  ): Promise<void> {
    async function* queries(): AsyncIterable<Uint8Array> {
      for (const [oid] of batch) {
        yield Buffer.from(`${oid}\n`, "ascii");
      }
    }
    const totalBytes = batch.reduce((sum, [, size]) => sum + size, 0);
    const cap = totalBytes + batch.length * 128 + 4096;
    const result = await this.runner.runWithStdin(catFileBatchArgs(), queries(), cap);
    const buf = result.stdout;
    let offset = 0;
    for (const [oid, expectedSize] of batch) {
      const newline = buf.indexOf(0x0a, offset);
      if (newline < 0) {
        throw new ChangeImpactError("E_GIT", "Truncated cat-file --batch response.");
      }
      const header = buf.subarray(offset, newline).toString("ascii");
      offset = newline + 1;
      if (header === `${oid} missing`) {
        throw new ChangeImpactError("E_GIT_UNSUPPORTED", `Object is missing: ${oid}`, { oid });
      }
      const match = /^([0-9a-f]{40}) blob (0|[1-9][0-9]*)$/u.exec(header);
      if (match === null || match[1] !== oid) {
        throw new ChangeImpactError("E_GIT", "Malformed or mis-identified cat-file --batch response.");
      }
      const sizeToken = match[2] as string;
      if (sizeToken.length > 16 || Number(sizeToken) !== expectedSize) {
        throw new ChangeImpactError("E_GIT", `cat-file --batch size mismatch for blob ${oid}.`);
      }
      if (offset + expectedSize > buf.length) {
        throw new ChangeImpactError("E_GIT", "Truncated cat-file --batch blob content.");
      }
      out.set(oid, Buffer.from(buf.subarray(offset, offset + expectedSize)));
      offset += expectedSize;
      if (buf[offset] !== 0x0a) {
        throw new ChangeImpactError("E_GIT", "Missing LF terminator in cat-file --batch response.");
      }
      offset += 1;
    }
    if (offset !== buf.length) {
      throw new ChangeImpactError("E_GIT", "Extra bytes in cat-file --batch response.");
    }
  }

  /**
   * Bounded commit history (ADR-031 R7): newest-first (topo order) commit
   * path lists from the explicitly pinned head OID. Framing is
   * RS-separated `%H` headers with count-based `-z` raw records parsed by
   * the raw-diff parser into RawPath values — never line-split names.
   * Parsing is sequential and count-based: path bytes are consumed by
   * their NUL terminator regardless of content.
   * Merge commits contribute no paths under default log diff reporting.
   */
  async readCommitHistory(
    headOid: string,
    config: GitConfig,
    maxCommits = 200,
  ): Promise<CommitHistory> {
    const head = checkedOid(headOid);
    if (!Number.isSafeInteger(maxCommits) || maxCommits < 1 || maxCommits > 1000) {
      throw new ChangeImpactError("E_USAGE", "Invalid maxCommits bound for commit history.");
    }
    const shallowText = (await this.runner.run(revParseShallowArgs())).text.trim();
    if (shallowText !== "true" && shallowText !== "false") {
      throw new ChangeImpactError("E_GIT", "Malformed --is-shallow-repository response.");
    }
    const result = await this.runner.run(logHistoryArgs(maxCommits, head));
    const commits = parseCommitHistory(result.stdout, config.rawPathBytes);
    if (shallowText === "true" && commits.length > 0) {
      // Drop the grafted boundary commit (its diff is against the empty
      // tree and would fabricate co-change/churn counts). Detected by
      // parent absence, not by window position.
      const oldest = commits[commits.length - 1] as CommitHistoryEntry;
      let hasParent = true;
      try {
        await this.runner.run(revParseParentArgs(oldest.oid));
      } catch (error) {
        if ((error as { code?: string }).code !== "E_GIT") throw error;
        hasParent = false;
      }
      if (!hasParent) commits.pop();
    }
    if (commits.length === 0 && shallowText !== "true") {
      throw new ChangeImpactError("E_GIT", "Empty commit history for a pinned head OID.");
    }
    if (commits.length > maxCommits) {
      throw new ChangeImpactError("E_GIT", "Commit history exceeded the requested window.");
    }
    return { commits, shallow: shallowText === "true" };
  }

  /** Git blob OID of a worktree file, computed without writing objects. */
  async hashWorktreeFile(displayPath: string, config: GitConfig): Promise<string> {
    const result = await this.runner.run(hashObjectArgs(displayPath, config.rawPathBytes));
    return checkedOid(result.text.trim());
  }

  /**
   * Stage 2: direct commit-to-commit raw diff. The caller supplies the already
   * resolved effective base OID; this method never resolves refs, never reads
   * GitConfig.comparison and never invokes merge-base.
   */
  async readRawDiffCommit(
    baseOid: string,
    headOid: string,
    config: GitConfig,
    options?: { readonly retainSpans?: boolean },
  ): Promise<RawDiffRetrieval> {
    const base = checkedOid(baseOid);
    const head = checkedOid(headOid);
    const result = await this.runner.run(rawDiffCommitArgs(base, head, config));
    const retainSpans = options?.retainSpans === true;
    const parsed = parseRawDiff(result.stdout, {
      maxRecords: config.maxChangedFiles,
      maxPathBytes: config.rawPathBytes,
      ...(retainSpans ? { retainSpans: true } : {}),
    });
    const unmerged = parsed.records.find((record) => record.kind === "unmerged");
    if (unmerged !== undefined) {
      throw new ChangeImpactError("E_GIT_UNMERGED", "Unmerged record in raw diff.", {
        path: unmerged.path.display,
      });
    }
    return {
      records: parsed.records,
      gaps: parsed.gaps,
      incomplete: parsed.incomplete,
      baseOid: base,
      headOid: head,
      comparison: "direct",
      ...(retainSpans
        ? { bytes: result.stdout, spans: parsed.spans as readonly RawDiffSpan[] }
        : {}),
    };
  }

  /** Stage 2: direct pinned-commit-to-working-tree raw diff. */
  async readRawDiffWorktree(
    pinnedHeadOid: string,
    config: GitConfig,
  ): Promise<WorktreeDiffRetrieval> {
    const head = checkedOid(pinnedHeadOid);
    const result = await this.runner.run(rawDiffWorktreeArgs(head, config));
    const parsed = parseRawDiff(result.stdout, {
      maxRecords: config.maxChangedFiles,
      maxPathBytes: config.rawPathBytes,
    });
    const unmerged = parsed.records.find((record) => record.kind === "unmerged");
    if (unmerged !== undefined) {
      throw new ChangeImpactError("E_GIT_UNMERGED", "Unmerged record in raw diff.", {
        path: unmerged.path.display,
      });
    }
    return {
      records: parsed.records,
      gaps: parsed.gaps,
      incomplete: parsed.incomplete,
      range: { kind: "worktree", baseOid: head, head: "worktree" },
    };
  }

  /**
   * Stage 2: live porcelain observation. It takes no pinned OID and is never
   * described as relative to one. Unmerged pairs fail with E_GIT_UNMERGED.
   */
  async readPorcelainStatus(config: GitConfig): Promise<PorcelainRetrieval> {
    const result = await this.runner.run(porcelainStatusArgs(config.includeUntracked));
    const parsed = parsePorcelainStatus(result.stdout, {
      maxRecords: config.maxChangedFiles,
      maxPathBytes: config.rawPathBytes,
    });
    const unmerged = parsed.records.find((record) => record.kind === "unmerged");
    if (unmerged !== undefined) {
      throw new ChangeImpactError("E_GIT_UNMERGED", "Repository has unmerged index entries.", {
        path: unmerged.path.display,
      });
    }
    return {
      records: parsed.records,
      gaps: parsed.gaps,
      incomplete: parsed.incomplete,
      observation: "independent",
    };
  }

  /**
   * Stage 2: all best merge bases. Exit 1 with empty stdout means no common
   * ancestor; all other failures retain their typed runner semantics.
   */
  async readMergeBases(baseOid: string, headOid: string): Promise<string[]> {
    const result = await this.runner.runWithAllowedExits(
      mergeBaseAllArgs(baseOid, headOid),
      [0, 1],
    );
    if (result.exitCode === 1) {
      if (result.stdout.length !== 0) {
        throw new ChangeImpactError("E_GIT", "Malformed merge-base output.", {
          reason: "invalid-merge-base-output",
        });
      }
      throw new ChangeImpactError("E_GIT_MERGE_BASE_NOT_FOUND", "No merge base exists.");
    }
    if (result.stdout.length === 0) {
      throw new ChangeImpactError("E_GIT", "Empty merge-base output.", {
        reason: "invalid-merge-base-output",
      });
    }
    const oids: string[] = [];
    for (const line of result.stdout.toString("latin1").split(/\r?\n/u)) {
      if (line === "") continue;
      if (!/^[0-9a-f]{40}$/u.test(line)) {
        throw new ChangeImpactError("E_GIT", "Invalid merge-base OID.", {
          reason: "invalid-merge-base-output",
        });
      }
      oids.push(line);
    }
    if (oids.length === 0) {
      throw new ChangeImpactError("E_GIT", "Empty merge-base output.", {
        reason: "invalid-merge-base-output",
      });
    }
    return [...new Set(oids)].sort();
  }

  /**
   * Stage 2 combined worktree observation. The raw diff uses the pinned OID;
   * status is a separate live observation. The result is explicitly non-atomic.
   */
  async readWorkingTreeChangeProbe(
    selection: ComparisonSelection,
    pinnedHeadOid: string,
    config: GitConfig,
  ): Promise<{
    rawDiff: WorktreeDiffRetrieval;
    status: PorcelainRetrieval;
    metadata: ComparisonMetadata;
    gitlinkPaths: readonly string[];
  }> {
    const head = checkedOid(pinnedHeadOid);
    const effective = selectEffectiveBase(
      selection.requestedBaseOid,
      selection.mergeBaseOids,
      selection.comparisonMode,
    );
    const rawDiff = await this.readRawDiffWorktree(head, config);
    const status = await this.readPorcelainStatus(config);

    const tree = await this.readTree(await this.resolveTree(head), config);
    const treePaths = new Set(tree.map((entry) => entry.path.rawBase64));
    const gitlinks = new Set(
      tree.filter((entry) => entry.mode === "submodule").map((entry) => entry.path.rawBase64),
    );
    const diffPaths = new Set<string>();
    for (const record of rawDiff.records) {
      const paths =
        record.kind === "rename" || record.kind === "copy"
          ? [record.oldPath, record.newPath]
          : [record.path];
      for (const rawPath of paths) {
        diffPaths.add(rawPath.rawBase64);
        if (record.oldMode === "submodule" || record.newMode === "submodule") {
          gitlinks.add(rawPath.rawBase64);
        }
      }
    }

    const gaps: AnalysisGap[] = [...status.gaps];
    let incomplete = status.incomplete;
    const gitlinkAffected = new Set<string>();
    const unclassified = new Set<string>();
    for (const record of status.records) {
      if (record.kind === "untracked") continue; // known untracked, no tree evidence required
      const key = record.path.rawBase64;
      if (gitlinks.has(key)) {
        gitlinkAffected.add(key);
        continue;
      }
      if (!diffPaths.has(key) && !treePaths.has(key)) {
        unclassified.add(key);
      }
    }
    if (gitlinkAffected.size > 0) {
      gaps.push({
        code: "submodule-unsupported",
        detail: "gitlink-mode-160000",
        count: gitlinkAffected.size,
      });
    }
    if (unclassified.size > 0) {
      gaps.push({
        code: "scan-error",
        detail: "unclassified-path-kind",
        count: unclassified.size,
      });
    }
    if (gitlinkAffected.size > 0 || unclassified.size > 0) incomplete = true;

    return {
      rawDiff,
      status: { ...status, gaps, incomplete },
      metadata: {
        ...selection,
        effectiveBaseOid: effective,
        headOid: head,
        commitDiff: null,
        worktreeDiff: rawDiff.range,
        statusObservation: "independent",
        observation: "non-atomic",
      },
      gitlinkPaths: [...gitlinks].sort(compareBase64Bytes),
    };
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

  /**
   * ADR-025 working-tree snapshot over captured manifest files: entries are
   * the captured files (objectRef = content hash), with RawPath identity from
   * the pinned tree or caller-supplied record paths, decoded from display
   * only as a last resort. Modes come from the pinned tree, caller hints,
   * or the `file` default. The capture is a consistency-checked observation,
   * never claimed as an atomic filesystem snapshot.
   */
  async buildWorktreeSnapshot(
    pinnedOid: string,
    config: GitConfig,
    files: readonly {
      readonly path: string;
      readonly contentHash: string;
      readonly size: number;
    }[],
    options: {
      readonly includeUntracked: boolean;
      readonly knownPaths?: ReadonlyMap<string, RawPath>;
      readonly modesByDisplay?: ReadonlyMap<string, GitMode>;
    },
  ): Promise<Snapshot> {
    const validated = checkedOid(pinnedOid);
    const pinnedTree = await this.readTree(await this.resolveTree(validated), config);
    const pinnedByDisplay = new Map(pinnedTree.map((entry) => [entry.path.display, entry] as const));
    const tree: GitTreeEntry[] = files.map((file) => {
      const pinned = pinnedByDisplay.get(file.path);
      const rawPath: RawPath =
        pinned?.path ??
        options.knownPaths?.get(file.path) ??
        rawPathFromBytes(decodeRawPathDisplay(file.path), config.rawPathBytes);
      return {
        path: rawPath,
        objectRef: file.contentHash,
        mode: options.modesByDisplay?.get(file.path) ?? pinned?.mode ?? "file",
        size: file.size,
      };
    });
    tree.sort((a, b) =>
      Buffer.compare(
        Buffer.from(a.path.rawBase64, "base64"),
        Buffer.from(b.path.rawBase64, "base64"),
      ),
    );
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
        kind: "working-tree",
        commitSha: validated,
        dirty: true,
        includeUntracked: options.includeUntracked,
        treeDigest: digest,
      }),
      repositoryId: this.identity.id,
      kind: "working-tree",
      commitSha: validated,
      dirty: true,
      includeUntracked: options.includeUntracked,
      treeDigest: digest,
      tree,
      gaps: [],
    };
  }
}
