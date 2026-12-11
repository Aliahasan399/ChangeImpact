/**
 * ADR-030 Stage 3 patch feed (T5): structural classification (§9), object
 * preflight integration (§§11–12), and bounded `diff-pairs` execution over
 * retained raw spans (§§4, 7, 13, 28). Patch *parsing* (serializers,
 * grammar, bijection) belongs to T6; `FileChange` assembly to T7 — this
 * module stops at the bounded raw patch bytes plus the classified inputs.
 */
import {
  ChangeImpactError,
  type FileChangeKind,
  type GitConfig,
} from "@changeimpact/core";
import { diffPairsArgs, type GitRunner } from "./exec.js";
import { preflightBlobSizes } from "./preflight.js";
import {
  validateRawDiffSpans,
  type RawDiffRecord,
  type RawDiffSpan,
} from "./raw-diff.js";

export interface SynthesizedChange {
  readonly record: RawDiffRecord;
  readonly changeKind: FileChangeKind;
  readonly gapDetail: string | null;
}

export interface ClassifiedChanges {
  readonly candidates: readonly RawDiffRecord[];
  readonly synthesized: readonly SynthesizedChange[];
}

function kindByStatus(record: RawDiffRecord): FileChangeKind {
  switch (record.status) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified";
  }
}

/**
 * ADR-030 §9 ordered structural classification (first match wins):
 * unmerged→throw; consistency violations→`E_GIT`; unknown→unsupported;
 * gitlink→unsupported; typechange→type-changed; symlink→per-kind;
 * same-OID mode-only M→mode-only; same-OID R/C→renamed/copied; else
 * patch candidate. Pure and deterministic; `records` keep input order in
 * both output lists.
 */
export function classifyRawRecords(
  records: readonly RawDiffRecord[],
): ClassifiedChanges {
  const candidates: RawDiffRecord[] = [];
  const synthesized: SynthesizedChange[] = [];
  const violation = (message: string): never => {
    throw new ChangeImpactError("E_GIT", message);
  };

  for (const record of records) {
    if (record.kind === "unmerged") {
      throw new ChangeImpactError(
        "E_GIT_UNMERGED",
        "Unmerged entries cannot be patch-fed.",
      );
    }
    // Consistency violations: absent sides are coherent null pairs; A has
    // an absent old side, D an absent new side, every other kind has both.
    const oldAbsent = record.oldMode === null;
    const newAbsent = record.newMode === null;
    if (oldAbsent !== (record.oldOid === null) || newAbsent !== (record.newOid === null)) {
      violation(`Incoherent absent-side pattern for ${record.status} record.`);
    }
    if (record.kind === "add" ? !oldAbsent : record.kind === "delete" ? !newAbsent : oldAbsent || newAbsent) {
      violation(`Absent-side pattern does not match ${record.status} record.`);
    }
    const sameOid =
      record.oldOid !== null && record.oldOid === record.newOid;
    if (record.kind === "modify" && sameOid && record.oldMode === record.newMode) {
      violation("Same-OID same-mode modification is inconsistent.");
    }
    if (
      (record.kind === "rename" || record.kind === "copy") &&
      sameOid &&
      record.similarity !== 100
    ) {
      violation("Same-OID rename/copy must have similarity 100.");
    }
    if (record.kind === "modify" && record.dissimilarity !== null && sameOid) {
      violation("Same-OID modification cannot carry a dissimilarity score.");
    }

    if (record.kind === "unknown") {
      synthesized.push({ record, changeKind: "unsupported", gapDetail: "raw-status-X" });
    } else if (record.oldMode === "submodule" || record.newMode === "submodule") {
      synthesized.push({ record, changeKind: "unsupported", gapDetail: "mode-160000" });
    } else if (record.kind === "typechange") {
      synthesized.push({ record, changeKind: "type-changed", gapDetail: "status-T" });
    } else if (record.oldMode === "symlink" || record.newMode === "symlink") {
      synthesized.push({ record, changeKind: kindByStatus(record), gapDetail: "mode-120000" });
    } else if (record.kind === "modify" && sameOid) {
      synthesized.push({ record, changeKind: "mode-only", gapDetail: "same-oid-mode-change" });
    } else if ((record.kind === "rename" || record.kind === "copy") && sameOid) {
      synthesized.push({
        record,
        changeKind: record.kind === "rename" ? "renamed" : "copied",
        gapDetail: null,
      });
    } else {
      candidates.push(record);
    }
  }
  return { candidates, synthesized };
}

export interface PatchFeedResult {
  /** Exact stdout bytes of the bounded diff-pairs execution (empty when nothing was fed). */
  readonly patch: Buffer;
  /** Records actually fed, in canonical order. */
  readonly fed: readonly RawDiffRecord[];
  /** Synthesized entries (never fed, never preflighted). */
  readonly synthesized: readonly SynthesizedChange[];
}

/**
 * Execute the bounded Stage 3 commit-to-commit patch feed (ADR-030 §§9–13):
 * validate spans against the buffer, classify, preflight candidate object
 * sizes, synthesize per-side oversize entries, enforce the aggregate
 * `maxTotalBlobBytes` budget over the final fed set (BigInt, repeated blobs
 * counted per pair), then stream fed spans as subarray views to
 * `diff-pairs` under `min(maxPatchBytes, maxOutputBytes)`. Any failure is
 * atomic: no partial result is returned.
 */
export async function readPatchFeed(
  runner: GitRunner,
  buffer: Uint8Array,
  records: readonly RawDiffRecord[],
  spans: readonly RawDiffSpan[],
): Promise<PatchFeedResult> {
  const config: GitConfig = runner.config;
  validateRawDiffSpans(buffer, records, spans, { maxPathBytes: config.rawPathBytes });

  const { candidates, synthesized } = classifyRawRecords(records);
  const spanByRecord = new Map<RawDiffRecord, RawDiffSpan>();
  records.forEach((record, index) => {
    spanByRecord.set(record, spans[index] as RawDiffSpan);
  });

  const presentOids: string[] = [];
  for (const record of candidates) {
    if (record.oldOid !== null) presentOids.push(record.oldOid);
    if (record.newOid !== null) presentOids.push(record.newOid);
  }
  const sizes = await preflightBlobSizes(runner, presentOids, {
    maxChangedFiles: config.maxChangedFiles,
  });

  const maxBlob = BigInt(config.maxBlobBytes);
  const fed: RawDiffRecord[] = [];
  const allSynthesized: SynthesizedChange[] = [...synthesized];
  let totalBytes = 0n;
  for (const record of candidates) {
    const oldSize = record.oldOid === null ? 0n : (sizes.get(record.oldOid) as bigint);
    const newSize = record.newOid === null ? 0n : (sizes.get(record.newOid) as bigint);
    if (oldSize > maxBlob || newSize > maxBlob) {
      allSynthesized.push({
        record,
        changeKind: kindByStatus(record),
        gapDetail: "blob-size-exceeds-maxBlobBytes",
      });
      continue;
    }
    fed.push(record);
    totalBytes += oldSize + newSize;
  }
  if (totalBytes > BigInt(config.maxTotalBlobBytes)) {
    throw new ChangeImpactError(
      "E_LIMIT_EXCEEDED",
      `Aggregate fed blob bytes ${totalBytes.toString()} exceed maxTotalBlobBytes ${config.maxTotalBlobBytes}.`,
    );
  }

  if (fed.length === 0) {
    return { patch: Buffer.alloc(0), fed, synthesized: allSynthesized };
  }

  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  async function* feed(): AsyncIterable<Uint8Array> {
    for (const record of fed) {
      const span = spanByRecord.get(record) as RawDiffSpan;
      yield source.subarray(span.start, span.end);
    }
  }
  const cap = Math.min(config.maxPatchBytes, config.maxOutputBytes);
  const result = await runner.runWithStdin(diffPairsArgs(), feed(), cap);
  if (result.stderr.length > 0) {
    throw new ChangeImpactError(
      "E_GIT",
      "diff-pairs exited 0 with nonempty stderr.",
    );
  }
  return { patch: result.stdout, fed, synthesized: allSynthesized };
}
