import { createHash } from "node:crypto";
import { sep } from "node:path";

declare const brand: unique symbol;

export type Brand<T, B extends string> = T & {
  readonly [brand]: B;
};

export type FileId = Brand<string, "FileId">;
export type SymbolId = Brand<string, "SymbolId">;
export type EdgeId = Brand<string, "EdgeId">;
export type Oid = Brand<string, "Oid">;
export type RepositoryId = Brand<string, "RepositoryId">;
export type SnapshotId = Brand<string, "SnapshotId">;
export type AnalysisId = Brand<string, "AnalysisId">;
export type ChangeSetId = Brand<string, "ChangeSetId">;
export type FileChangeId = Brand<string, "FileChangeId">;
export type HunkId = Brand<string, "HunkId">;
export type SymbolChangeId = Brand<string, "SymbolChangeId">;
export type RawPathDigest = Brand<string, "RawPathDigest">;
export type TreeDigest = Brand<string, "TreeDigest">;
export type ConfigHash = Brand<string, "ConfigHash">;

export type HashPart = string | number | boolean;

function encodePart(part: HashPart): string {
  const text = String(part);
  return `${text.length}:${text}`;
}

/** Domain-separated, length-prefixed SHA-256. No ambiguous concatenation. */
export function canonicalHash(domain: string, parts: readonly HashPart[]): string {
  const hash = createHash("sha256");
  hash.update(encodePart(domain));
  for (const part of parts) {
    hash.update(encodePart(part));
  }
  return hash.digest("hex");
}

function sortedObjectParts(
  value: Readonly<Record<string, HashPart>>,
): HashPart[] {
  return Object.keys(value)
    .sort()
    .flatMap((key) => [key, value[key] as HashPart]);
}

export function stableObjectHash(
  domain: string,
  value: Readonly<Record<string, HashPart>>,
): ConfigHash {
  return canonicalHash(domain, sortedObjectParts(value)) as ConfigHash;
}

export function toPosixPath(value: string): string {
  return sep === "\\" ? value.replaceAll("\\", "/") : value;
}

export function fileId(path: string): FileId {
  return `file:${path}` as FileId;
}

export function symbolId(
  filePath: string,
  qualifiedName: string,
  startOffset: number,
  kind: string,
): SymbolId {
  return `symbol:${filePath}#${encodeURIComponent(qualifiedName)}@${startOffset}:${kind}` as SymbolId;
}

export function dependencyEdgeId(
  fromId: string,
  toId: string,
  kind: string,
  spanStart: number | undefined,
): EdgeId {
  const span = spanStart === undefined ? "file" : String(spanStart);
  return `edge:${fromId}->${toId}:${kind}:${span}` as EdgeId;
}

export function oid(value: string): Oid {
  return value as Oid;
}

export function repositoryIdentityId(
  provider: string,
  rootDigest: string,
  remoteUrlHash?: string,
): RepositoryId {
  return canonicalHash("changeimpact.repository.v1", [
    provider,
    rootDigest,
    remoteUrlHash ?? "",
  ]) as RepositoryId;
}

export interface TreeDigestEntry {
  rawPathBase64: string;
  rawDigest: string;
  mode: string;
  objectRef: string;
  size: number;
}

function compareBase64Bytes(a: string, b: string): number {
  const left = Buffer.from(a, "base64");
  const right = Buffer.from(b, "base64");
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] as number) - (right[index] as number);
    if (delta !== 0) {
      return delta;
    }
  }
  return left.length - right.length;
}

export function treeDigest(entries: readonly TreeDigestEntry[]): TreeDigest {
  const sorted = [...entries].sort((a, b) =>
    compareBase64Bytes(a.rawPathBase64, b.rawPathBase64),
  );
  return canonicalHash(
    "changeimpact.tree.v1",
    sorted.flatMap((entry) => [
      entry.rawPathBase64,
      entry.rawDigest,
      entry.mode,
      entry.objectRef,
      entry.size,
    ]),
  ) as TreeDigest;
}

export function rawPathDigest(raw: Uint8Array | string): RawPathDigest {
  const bytes = typeof raw === "string" ? Buffer.from(raw, "base64") : raw;
  return createHash("sha256").update(bytes).digest("hex") as RawPathDigest;
}

/**
 * Snapshot identity is **content-only** (ADR-025).
 *
 * It deliberately excludes repository identity, because `repositoryId` is
 * derived from the absolute checkout path and would make the same commit
 * produce different snapshot IDs in two clones. Repository identity stays
 * available separately on `Snapshot.repositoryId` and in repository metadata.
 */
export interface SnapshotIdInput {
  kind: "commit" | "working-tree";
  commitSha?: string;
  dirty: boolean;
  includeUntracked: boolean;
  treeDigest: string;
}

export function snapshotId(input: SnapshotIdInput): SnapshotId {
  return canonicalHash("changeimpact.snapshot.v1", [
    input.kind,
    input.commitSha ?? "",
    input.dirty,
    input.includeUntracked,
    input.treeDigest,
  ]) as SnapshotId;
}

export interface AnalysisIdInput {
  baseSnapshotId: string;
  headSnapshotId: string;
  gitConfigHash: string;
  effectiveLimitsHash: string;
  analyzerVersion: string;
  gitIntelVersion: string;
  gitVersion: string;
  reportSchemaVersion: string;
  /** Phase 4 inputs digest (ADR-031 R4); `analysis.v3` domain since P4-2. */
  phase4Digest: string;
}

export function analysisId(input: AnalysisIdInput): AnalysisId {
  return canonicalHash("changeimpact.analysis.v3", [
    input.baseSnapshotId,
    input.headSnapshotId,
    input.gitConfigHash,
    input.effectiveLimitsHash,
    input.analyzerVersion,
    input.gitIntelVersion,
    input.gitVersion,
    input.reportSchemaVersion,
    input.phase4Digest,
  ]) as AnalysisId;
}

export function changeSetId(
  baseSnapshotId: string,
  headSnapshotId: string,
  comparison: string,
): ChangeSetId {
  return canonicalHash("changeimpact.changeset.v1", [
    baseSnapshotId,
    headSnapshotId,
    comparison,
  ]) as ChangeSetId;
}

export function fileChangeId(
  changeSetIdValue: string,
  rawDigest: string,
  kind: string,
): FileChangeId {
  return canonicalHash("changeimpact.filechange.v1", [
    changeSetIdValue,
    rawDigest,
    kind,
  ]) as FileChangeId;
}

export function hunkId(
  changeId: string,
  oldStart: number,
  oldLines: number,
  newStart: number,
  newLines: number,
): HunkId {
  return canonicalHash("changeimpact.hunk.v1", [
    changeId,
    oldStart,
    oldLines,
    newStart,
    newLines,
  ]) as HunkId;
}

export function symbolChangeId(
  changeId: string,
  hunkIdValue: string | undefined,
  symbolIdValue: string | undefined,
  kind: string,
): SymbolChangeId {
  return canonicalHash("changeimpact.symbolchange.v1", [
    changeId,
    hunkIdValue ?? "file",
    symbolIdValue ?? "file-level",
    kind,
  ]) as SymbolChangeId;
}

export function impactFindingId(
  targetType: string,
  targetId: string,
  classification: string,
  depth: number,
  evidencePath: readonly string[],
): string {
  return canonicalHash("changeimpact.impact-finding.v1", [
    targetType,
    targetId,
    classification,
    depth,
    evidencePath.join("\u0001"),
  ]);
}

export function evidenceId(edgeId: string): string {
  return canonicalHash("changeimpact.evidence.v1", [edgeId]);
}

export function testRecommendationId(
  findingId: string,
  testFileId: string,
  tier: number,
  basis: string,
): string {
  return canonicalHash("changeimpact.test-recommendation.v1", [
    findingId,
    testFileId,
    tier,
    basis,
  ]);
}

export function riskAssessmentId(findingId: string, modelVersion: string): string {
  return canonicalHash("changeimpact.risk-assessment.v1", [findingId, modelVersion]);
}

export function testGapId(findingId: string, reason: string): string {
  return canonicalHash("changeimpact.test-gap.v1", [findingId, reason]);
}

// Backward-compatible aliases for Phase 1 call sites.
export function gitConfigHash(
  value: Readonly<Record<string, HashPart>>,
): ConfigHash {
  return stableObjectHash("changeimpact.gitconfig.v1", value);
}

export function effectiveLimitsHash(
  value: Readonly<Record<string, HashPart>>,
): ConfigHash {
  return stableObjectHash("changeimpact.effectivelimits.v1", value);
}
