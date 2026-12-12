/**
 * ADR-026 deterministic changed-symbol mapping (M2-4).
 *
 * Pure derivation over Phase 1 analyzer artifacts plus the assembled
 * `GitChangeSet`: symbols are never mutated; cross-revision state
 * (ordinal, logical key, match certainty) lives only in these derived
 * structures. Same-path groups match by `(rawPathDigest, qualifiedName,
 * kind)`; rename groups by Git's file-level association with certainty
 * capped at `probable` (`inferred` when both hashes differ). Ordinal is
 * only a disambiguation hint — ordinal-only pairs are `inferred` with an
 * `ambiguous-symbol-match` gap, never `confirmed`, and unpaired symbols
 * become explicit additions/deletions rather than fabricated continuity.
 */
import {
  symbolChangeId,
  type AnalysisArtifacts,
  type AnalysisGap,
  type Certainty,
  type FileChange,
  type FileNode,
  type GitChangeSet,
  type SymbolChange,
  type SymbolNode,
} from "@changeimpact/core";
import { ChangeImpactError } from "@changeimpact/core";

export interface SymbolMappingOptions {
  /** Per-hunk matched-symbol cap (primary + alsoMatched). Default 16. */
  readonly maxSymbolMatchesPerHunk?: number;
  /** Optional raw file contents keyed by display path, enabling comment-only proof. */
  readonly baseContents?: ReadonlyMap<string, string>;
  readonly headContents?: ReadonlyMap<string, string>;
}

export interface SymbolMappingResult {
  readonly symbolChanges: SymbolChange[];
  readonly gaps: AnalysisGap[];
}

interface DerivedSymbol {
  readonly symbol: SymbolNode;
  readonly ordinal: number;
}

interface Pairing {
  readonly head: DerivedSymbol;
  readonly certainty: Certainty;
  readonly basis: string;
  readonly ambiguous: boolean;
  readonly unstable: boolean;
}

function byStartThenId(a: SymbolNode, b: SymbolNode): number {
  if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function deriveOrdinals(symbols: readonly SymbolNode[]): Map<string, DerivedSymbol> {
  const groups = new Map<string, SymbolNode[]>();
  for (const symbol of symbols) {
    const key = `${symbol.qualifiedName}\u0001${symbol.kind}`;
    const group = groups.get(key) ?? [];
    group.push(symbol);
    groups.set(key, group);
  }
  const derived = new Map<string, DerivedSymbol>();
  for (const group of groups.values()) {
    const sorted = [...group].sort(byStartThenId);
    sorted.forEach((symbol, ordinal) => {
      derived.set(symbol.id, { symbol, ordinal });
    });
  }
  return derived;
}

function hashBasis(
  oldSymbol: SymbolNode,
  newSymbol: SymbolNode,
  rename: boolean,
): { certainty: Certainty; basis: string; unstable: boolean } | null {
  const sigEq = oldSymbol.signatureHash === newSymbol.signatureHash;
  const bodyEq = oldSymbol.bodyHash === newSymbol.bodyHash;
  if (!sigEq && !bodyEq) return null;
  const basis = sigEq && bodyEq ? "signature-and-body-hash" : sigEq ? "signature-hash" : "body-hash";
  return {
    certainty: rename ? "probable" : "confirmed",
    basis: rename ? `rename-${basis}` : basis,
    unstable: false,
  };
}

function pairGroup(
  baseGroup: readonly DerivedSymbol[],
  headGroup: readonly DerivedSymbol[],
  rename: boolean,
  filePath: string,
  gaps: AnalysisGap[],
): Map<string, Pairing> {
  const byBaseId = new Map<string, Pairing>();
  const pairedHead = new Set<string>();
  const unpairedBase = new Set(baseGroup.map((d) => d.symbol.id));
  const unpairedHead = new Set(headGroup.map((d) => d.symbol.id));

  const link = (
    base: DerivedSymbol,
    head: DerivedSymbol,
    certainty: Certainty,
    basis: string,
    ambiguous: boolean,
    unstable: boolean,
  ): void => {
    byBaseId.set(base.symbol.id, { head, certainty, basis, ambiguous, unstable });
    pairedHead.add(head.symbol.id);
    unpairedBase.delete(base.symbol.id);
    unpairedHead.delete(head.symbol.id);
    if (unstable) {
      gaps.push({
        code: "unstable-symbol-match",
        detail: basis,
        count: 1,
        filePath,
      });
    }
    if (ambiguous) {
      gaps.push({
        code: rename ? "rename-ambiguous" : "ambiguous-symbol-match",
        detail: basis,
        count: 1,
        filePath,
      });
    }
  };

  if (baseGroup.length === 1 && headGroup.length === 1) {
    const base = baseGroup[0] as DerivedSymbol;
    const head = headGroup[0] as DerivedSymbol;
    const hashed = hashBasis(base.symbol, head.symbol, rename);
    if (hashed !== null) {
      link(base, head, hashed.certainty, hashed.basis, false, false);
    } else if (rename) {
      link(base, head, "inferred", "rename-same-name-kind-only", false, true);
    } else {
      link(base, head, "probable", "same-name-kind-only", false, true);
    }
    return byBaseId;
  }

  // Multi-candidate phases: signature hash, then body hash.
  for (const hashField of ["signatureHash", "bodyHash"] as const) {
    const baseByHash = new Map<string, DerivedSymbol[]>();
    for (const d of baseGroup) {
      if (!unpairedBase.has(d.symbol.id)) continue;
      const list = baseByHash.get(d.symbol[hashField]) ?? [];
      list.push(d);
      baseByHash.set(d.symbol[hashField], list);
    }
    const headByHash = new Map<string, DerivedSymbol[]>();
    for (const d of headGroup) {
      if (!unpairedHead.has(d.symbol.id)) continue;
      const list = headByHash.get(d.symbol[hashField]) ?? [];
      list.push(d);
      headByHash.set(d.symbol[hashField], list);
    }
    const hashes = [...baseByHash.keys()].filter((h) => headByHash.has(h)).sort();
    for (const hash of hashes) {
      const bases = (baseByHash.get(hash) ?? []).filter((d) => unpairedBase.has(d.symbol.id));
      const heads = (headByHash.get(hash) ?? []).filter((d) => unpairedHead.has(d.symbol.id));
      if (bases.length === 1 && heads.length === 1) {
        const base = bases[0] as DerivedSymbol;
        const head = heads[0] as DerivedSymbol;
        const hashed = hashBasis(base.symbol, head.symbol, rename);
        if (hashed !== null) link(base, head, hashed.certainty, hashed.basis, false, false);
        continue;
      }
      // Hash group with multiple candidates: pair by equal ordinal (hash-backed).
      for (const base of bases) {
        const head = heads.find(
          (h) => h.ordinal === base.ordinal && unpairedHead.has(h.symbol.id),
        );
        if (head === undefined) continue;
        const hashed = hashBasis(base.symbol, head.symbol, rename);
        if (hashed !== null) link(base, head, hashed.certainty, hashed.basis, false, false);
      }
    }
  }

  // Ordinal-only phase: unambiguous ordinal pairs are inferred + ambiguous.
  const headByOrdinal = new Map<number, DerivedSymbol[]>();
  for (const d of headGroup) {
    if (!unpairedHead.has(d.symbol.id)) continue;
    const list = headByOrdinal.get(d.ordinal) ?? [];
    list.push(d);
    headByOrdinal.set(d.ordinal, list);
  }
  for (const base of [...unpairedBase]
    .map((id) => baseGroup.find((d) => d.symbol.id === id) as DerivedSymbol)
    .sort((a, b) => a.ordinal - b.ordinal)) {
    const candidates = (headByOrdinal.get(base.ordinal) ?? []).filter((d) =>
      unpairedHead.has(d.symbol.id),
    );
    const sameOrdinalBase = [...unpairedBase].filter(
      (id) => (baseGroup.find((d) => d.symbol.id === id) as DerivedSymbol).ordinal === base.ordinal,
    );
    if (candidates.length === 1 && sameOrdinalBase.length === 1) {
      link(base, candidates[0] as DerivedSymbol, "inferred", "ordinal-hint-only", true, false);
    }
  }
  // Remaining multi-candidate leftovers are ambiguous by definition.
  if (unpairedBase.size > 0 && unpairedHead.size > 0 && (baseGroup.length > 1 || headGroup.length > 1)) {
    gaps.push({
      code: rename ? "rename-ambiguous" : "ambiguous-symbol-match",
      detail: "unresolved-candidates",
      count: 1,
      filePath,
    });
  }
  return byBaseId;
}

interface Matched {
  readonly primary: DerivedSymbol;
  readonly alsoIds: readonly string[];
}

function matchSide(
  symbols: readonly DerivedSymbol[],
  start: number,
  count: number,
  side: "old" | "new",
  cap: number,
): Matched | undefined {
  const candidates = symbols.filter((d) => {
    const s = d.symbol;
    if (count === 0) {
      // Insertion/deletion point rule (ADR-026): insertion prefers
      // startLine <= N <= endLine+1, deletion startLine <= N <= endLine.
      return side === "old"
        ? s.startLine <= start && start <= s.endLine + 1
        : s.startLine <= start && start <= s.endLine;
    }
    return s.startLine < start + count && start < s.endLine + 1;
  });
  candidates.sort((a, b) => {
    if (a.symbol.startOffset !== b.symbol.startOffset) {
      return b.symbol.startOffset - a.symbol.startOffset;
    }
    if (a.symbol.endOffset !== b.symbol.endOffset) {
      return a.symbol.endOffset - b.symbol.endOffset;
    }
    if (a.symbol.kind !== b.symbol.kind) return a.symbol.kind < b.symbol.kind ? -1 : 1;
    return a.symbol.id < b.symbol.id ? -1 : a.symbol.id > b.symbol.id ? 1 : 0;
  });
  const capped = candidates.slice(0, cap);
  const primary = capped[0];
  if (primary === undefined) return undefined;
  return { primary, alsoIds: capped.slice(1).map((d) => d.symbol.id) };
}

function spanText(content: string | undefined, symbol: SymbolNode): string | undefined {
  if (content === undefined) return undefined;
  return content.slice(symbol.startOffset, symbol.endOffset);
}

/**
 * Map assembled file changes to deterministic changed-symbol records.
 * Pure: inputs are never mutated.
 */
export function mapChangedSymbols(
  base: AnalysisArtifacts,
  head: AnalysisArtifacts,
  changeSet: GitChangeSet,
  options: SymbolMappingOptions = {},
): SymbolMappingResult {
  const cap = options.maxSymbolMatchesPerHunk ?? 16;
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new ChangeImpactError("E_USAGE", "Invalid maxSymbolMatchesPerHunk bound.");
  }
  const baseFileByPath = new Map(base.files.map((f) => [f.path, f]));
  const headFileByPath = new Map(head.files.map((f) => [f.path, f]));
  const baseSymbolsByFile = new Map<string, SymbolNode[]>();
  for (const s of base.symbols) {
    const list = baseSymbolsByFile.get(s.fileId) ?? [];
    list.push(s);
    baseSymbolsByFile.set(s.fileId, list);
  }
  const headSymbolsByFile = new Map<string, SymbolNode[]>();
  for (const s of head.symbols) {
    const list = headSymbolsByFile.get(s.fileId) ?? [];
    list.push(s);
    headSymbolsByFile.set(s.fileId, list);
  }

  const symbolChanges: SymbolChange[] = [];
  const gaps: AnalysisGap[] = [];

  for (const file of changeSet.files) {
    if (file.kind === "mode-only") continue;
    const renameAssoc = file.kind === "renamed" || file.kind === "copied";
    const baseFile: FileNode | undefined =
      file.oldPath !== undefined ? baseFileByPath.get(file.oldPath.display) : undefined;
    const headFile: FileNode | undefined =
      file.newPath !== undefined ? headFileByPath.get(file.newPath.display) : undefined;
    const baseDerived = deriveOrdinals(
      baseFile !== undefined ? (baseSymbolsByFile.get(baseFile.id) ?? []) : [],
    );
    const headDerived = deriveOrdinals(
      headFile !== undefined ? (headSymbolsByFile.get(headFile.id) ?? []) : [],
    );

    // Pairing per (qualifiedName, kind) group within this file association.
    // Copies never pair: destination symbols are additions and the source
    // is unchanged by definition (ADR-026 Copies), so pairing is skipped
    // and old-side mapping is suppressed for copied files below.
    const pairing = new Map<string, Pairing>();
    if (file.kind === "copied") {
      // Intentionally empty: pairedTogether stays false for every symbol.
    } else {
    const groupKey = (d: DerivedSymbol): string => `${d.symbol.qualifiedName}\u0001${d.symbol.kind}`;
    const baseGroups = new Map<string, DerivedSymbol[]>();
    for (const d of baseDerived.values()) {
      const list = baseGroups.get(groupKey(d)) ?? [];
      list.push(d);
      baseGroups.set(groupKey(d), list);
    }
    const headGroups = new Map<string, DerivedSymbol[]>();
    for (const d of headDerived.values()) {
      const list = headGroups.get(groupKey(d)) ?? [];
      list.push(d);
      headGroups.set(groupKey(d), list);
    }
    const groupKeys = [...new Set([...baseGroups.keys(), ...headGroups.keys()])].sort();
    for (const key of groupKeys) {
      const filePath = (file.newPath ?? file.oldPath)?.display ?? "";
      const sub = pairGroup(
        baseGroups.get(key) ?? [],
        headGroups.get(key) ?? [],
        renameAssoc,
        filePath,
        gaps,
      );
      for (const [baseId, pair] of sub) pairing.set(baseId, pair);
    }
    }
    const pairedHeadByBase = pairing;

    // Phase 1 (ADR-026): collect per-hunk primary matches into file-level
    // old/new matched sets. Empty hunks emit file-level changes immediately.
    interface PrimaryRecord {
      readonly derived: DerivedSymbol;
      readonly hunkId: string;
      readonly alsoIds: string[];
    }
    const oldPrimaries = new Map<string, PrimaryRecord>();
    const newPrimaries = new Map<string, PrimaryRecord>();
    const recordPrimary = (
      into: Map<string, PrimaryRecord>,
      match: Matched,
      hunkIdValue: string,
    ): void => {
      const existing = into.get(match.primary.symbol.id);
      if (existing === undefined) {
        into.set(match.primary.symbol.id, {
          derived: match.primary,
          hunkId: hunkIdValue,
          alsoIds: [...match.alsoIds],
        });
      } else {
        for (const id of match.alsoIds) {
          if (!existing.alsoIds.includes(id)) existing.alsoIds.push(id);
        }
      }
    };

    for (const hunk of file.hunks) {
      const oldMatch =
        file.kind === "copied"
          ? undefined
          : matchSide([...baseDerived.values()], hunk.oldStart, hunk.oldLines, "old", cap);
      const newMatch = matchSide([...headDerived.values()], hunk.newStart, hunk.newLines, "new", cap);

      if (oldMatch === undefined && newMatch === undefined) {
        symbolChanges.push({
          id: symbolChangeId(file.id, hunk.id, undefined, "file-level"),
          changeId: file.id,
          hunkId: hunk.id,
          targetPath: (file.newPath ?? file.oldPath) as NonNullable<FileChange["newPath"]>,
          kind: "file-level",
          certainty: "confirmed",
          confidenceBasis: "hunk-without-symbol-match",
          lineRange: {
            start: hunk.newLines > 0 ? hunk.newStart : hunk.oldStart,
            end: (hunk.newLines > 0 ? hunk.newStart + hunk.newLines : hunk.oldStart + hunk.oldLines),
          },
        });
        gaps.push({
          code: "unmapped-line-range",
          detail: "hunk-without-symbol-match",
          count: 1,
          ...(((file.newPath ?? file.oldPath)?.display !== undefined)
            ? { filePath: (file.newPath ?? file.oldPath)?.display as string }
            : {}),
        });
        continue;
      }
      if (oldMatch !== undefined) recordPrimary(oldPrimaries, oldMatch, hunk.id);
      if (newMatch !== undefined) recordPrimary(newPrimaries, newMatch, hunk.id);
    }

    // Phase 2: compare the matched sets through the logical pairing.
    const consumedHead = new Set<string>();
    for (const oldRec of oldPrimaries.values()) {
      const base = oldRec.derived;
      const pair = pairedHeadByBase.get(base.symbol.id);
      const headRec =
        pair !== undefined ? newPrimaries.get(pair.head.symbol.id) : undefined;
      if (pair !== undefined && headRec !== undefined) {
        consumedHead.add(pair.head.symbol.id);
        const headSym = headRec.derived;
        let kind: SymbolChange["kind"] | undefined;
        if (base.symbol.exported !== headSym.symbol.exported || base.symbol.defaultExport !== headSym.symbol.defaultExport) {
          kind = "export-changed";
        } else if (base.symbol.signatureHash !== headSym.symbol.signatureHash) {
          kind = "signature-changed";
        } else if (base.symbol.bodyHash !== headSym.symbol.bodyHash) {
          kind = "body-changed";
        } else {
          const oldText = spanText(options.baseContents?.get(base.symbol.path), base.symbol);
          const newText = spanText(options.headContents?.get(headSym.symbol.path), headSym.symbol);
          if (oldText !== undefined && newText !== undefined && oldText !== newText) {
            kind = "comment-only";
          }
        }
        if (kind !== undefined) {
          const also = [...new Set([...oldRec.alsoIds, ...headRec.alsoIds])];
          symbolChanges.push({
            id: symbolChangeId(file.id, oldRec.hunkId, headSym.symbol.id, kind),
            changeId: file.id,
            hunkId: oldRec.hunkId,
            targetPath: file.newPath as NonNullable<FileChange["newPath"]>,
            symbolId: headSym.symbol.id,
            oldSymbolId: base.symbol.id,
            newSymbolId: headSym.symbol.id,
            kind,
            certainty: pair.certainty,
            confidenceBasis: pair.basis,
            lineRange: { start: headSym.symbol.startLine, end: headSym.symbol.endLine },
            ...(also.length > 0 ? { alsoMatched: also } : {}),
          });
        }
        continue;
      }
      symbolChanges.push({
        id: symbolChangeId(file.id, oldRec.hunkId, base.symbol.id, "symbol-deleted"),
        changeId: file.id,
        hunkId: oldRec.hunkId,
        targetPath: (file.newPath ?? file.oldPath) as NonNullable<FileChange["newPath"]>,
        symbolId: base.symbol.id,
        oldSymbolId: base.symbol.id,
        kind: "symbol-deleted",
        certainty: pair?.certainty ?? "confirmed",
        confidenceBasis: pair?.basis ?? "deleted-lines",
        lineRange: { start: base.symbol.startLine, end: base.symbol.endLine },
        ...(oldRec.alsoIds.length > 0 ? { alsoMatched: [...oldRec.alsoIds] } : {}),
      });
    }
    for (const headRec of newPrimaries.values()) {
      if (consumedHead.has(headRec.derived.symbol.id)) continue;
      const headSym = headRec.derived;
      symbolChanges.push({
        id: symbolChangeId(file.id, headRec.hunkId, headSym.symbol.id, "symbol-added"),
        changeId: file.id,
        hunkId: headRec.hunkId,
        targetPath: file.newPath as NonNullable<FileChange["newPath"]>,
        symbolId: headSym.symbol.id,
        newSymbolId: headSym.symbol.id,
        kind: "symbol-added",
        certainty: "confirmed",
        confidenceBasis: "added-lines",
        lineRange: { start: headSym.symbol.startLine, end: headSym.symbol.endLine },
        ...(headRec.alsoIds.length > 0 ? { alsoMatched: [...headRec.alsoIds] } : {}),
      });
    }
  }

  return { symbolChanges, gaps };
}
