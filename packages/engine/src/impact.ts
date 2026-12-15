/**
 * Phase 3 impact traversal (ADR-008, ANALYSIS_ENGINE §8): deterministic
 * level-by-level reverse BFS from changed seed nodes over the head graph.
 *
 * Path selection per reached node (§8.2): shortest depth first, then
 * highest bottleneck (minimum edge confidence along the path), then the
 * lexicographically smallest ordered edge-ID sequence. Only the selected
 * primary path is retained (§8.2.1); alternatives are discarded.
 *
 * Three labeled passes share one node budget:
 * - scored: `confirmed`/`probable` edges only;
 * - inferred: additionally `inferred` edges — emitted only for nodes the
 *   scored pass did not reach (certainty `inferred`, never merged into
 *   scored counts);
 * - unknown: `unknown` edges only — listed with classification `unknown`
 *   and confidence 0, never scored.
 *
 * Seeds are changed head symbols (symbol changes with a head symbol) plus
 * changed head files (all kinds except `mode-only`, whose content is
 * unchanged). Deleted files/symbols have no head node to seed from; their
 * dependents surface through head analyzer gaps instead (documented v1
 * limitation). Public-surface classification (v1): the target file is a
 * package entry point (from `package.json` entry fields in the head
 * manifest) — for symbol targets the symbol must also be exported.
 * Test-file targets classify `test-only` before public-surface.
 */
import {
  ChangeImpactError,
  evidenceId,
  impactFindingId,
  type AnalysisArtifacts,
  type AnalysisGap,
  type Certainty,
  type DependencyEdge,
  type Evidence,
  type EvidenceKind,
  type FileNode,
  type GitChangeSet,
  type ImpactFinding,
  type ImpactResult,
  type ScanManifest,
  type SymbolChange,
} from "@changeimpact/core";

export interface ImpactOptions {
  /** Maximum BFS depth (default 8, range 0–64). */
  readonly maxDepth?: number;
  /** Maximum finalized traversal nodes across passes (default 50,000). */
  readonly maxTraversalNodes?: number;
  /** Head-manifest-relative paths of package entry-point files. */
  readonly entryPointPaths?: ReadonlySet<string> | readonly string[];
}

interface ResolvedImpactOptions {
  readonly maxDepth: number;
  readonly maxTraversalNodes: number;
  readonly entryPoints: ReadonlySet<string>;
}

function resolveImpactOptions(options: ImpactOptions = {}): ResolvedImpactOptions {
  const maxDepth = options.maxDepth ?? 8;
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 64) {
    throw new ChangeImpactError("E_USAGE", "Invalid impact maxDepth bound.");
  }
  const maxTraversalNodes = options.maxTraversalNodes ?? 50_000;
  if (
    !Number.isSafeInteger(maxTraversalNodes) ||
    maxTraversalNodes < 1 ||
    maxTraversalNodes > 1_000_000
  ) {
    throw new ChangeImpactError("E_USAGE", "Invalid impact maxTraversalNodes bound.");
  }
  return {
    maxDepth,
    maxTraversalNodes,
    entryPoints: new Set(options.entryPointPaths ?? []),
  };
}

const CERTAINTY_RANK: Record<Certainty, number> = {
  confirmed: 3,
  probable: 2,
  inferred: 1,
  unknown: 0,
};

function rankToCertainty(rank: number): Certainty {
  if (rank >= 3) return "confirmed";
  if (rank === 2) return "probable";
  if (rank === 1) return "inferred";
  return "unknown";
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = compareCodeUnits(a[i] as string, b[i] as string);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

interface NodeInfo {
  readonly id: string;
  readonly type: "file" | "symbol";
  readonly path: string;
  readonly isTest: boolean;
  readonly exported: boolean;
}

function buildNodeMap(artifacts: AnalysisArtifacts): Map<string, NodeInfo> {
  const nodes = new Map<string, NodeInfo>();
  for (const file of artifacts.files) {
    nodes.set(file.id, {
      id: file.id,
      type: "file",
      path: file.path,
      isTest: file.isTest,
      exported: false,
    });
  }
  for (const symbol of artifacts.symbols) {
    const file = artifacts.files.find((f) => f.id === symbol.fileId);
    nodes.set(symbol.id, {
      id: symbol.id,
      type: "symbol",
      path: symbol.path,
      isTest: file?.isTest ?? false,
      exported: symbol.exported,
    });
  }
  return nodes;
}

/** Reverse adjacency (dependency → dependents), each list sorted by edge id. */
export function buildReverseIndex(
  artifacts: AnalysisArtifacts,
): Map<string, DependencyEdge[]> {
  const nodes = buildNodeMap(artifacts);
  const index = new Map<string, DependencyEdge[]>();
  for (const edge of artifacts.edges) {
    if (!nodes.has(edge.fromId) || !nodes.has(edge.toId)) continue;
    const list = index.get(edge.toId) ?? [];
    list.push(edge);
    index.set(edge.toId, list);
  }
  for (const list of index.values()) {
    list.sort((a, b) => compareCodeUnits(a.id, b.id));
  }
  return index;
}

interface Best {
  readonly depth: number;
  readonly bottleneck: number;
  readonly weakestRank: number;
  readonly path: string[];
  readonly seedId: string;
}

interface PassOutcome {
  readonly best: Map<string, Best>;
  readonly truncatedByDepth: boolean;
  readonly nodeTruncated: boolean;
}

function runPass(
  seedIds: readonly string[],
  allowed: (certainty: Certainty) => boolean,
  reverse: ReadonlyMap<string, readonly DependencyEdge[]>,
  options: ResolvedImpactOptions,
  budget: { readonly counted: Set<string> },
): PassOutcome {
  const best = new Map<string, Best>();
  for (const seedId of seedIds) {
    best.set(seedId, {
      depth: 0,
      bottleneck: 1.0,
      weakestRank: CERTAINTY_RANK.confirmed,
      path: [],
      seedId,
    });
    budget.counted.add(seedId);
  }
  let frontier = [...seedIds].sort(compareCodeUnits);
  let depth = 0;
  let truncatedByDepth = false;

  while (frontier.length > 0 && depth < options.maxDepth) {
    const candidates = new Map<string, Best>();
    for (const nodeId of frontier) {
      const parent = best.get(nodeId) as Best;
      for (const edge of reverse.get(nodeId) ?? []) {
        if (!allowed(edge.certainty)) continue;
        const next = edge.fromId;
        if (best.has(next)) continue;
        const candidate: Best = {
          depth: depth + 1,
          bottleneck: Math.min(parent.bottleneck, edge.confidence),
          weakestRank: Math.min(parent.weakestRank, CERTAINTY_RANK[edge.certainty]),
          path: [...parent.path, edge.id],
          seedId: parent.seedId,
        };
        const existing = candidates.get(next);
        if (
          existing === undefined ||
          candidate.bottleneck > existing.bottleneck ||
          (candidate.bottleneck === existing.bottleneck &&
            comparePaths(candidate.path, existing.path) < 0)
        ) {
          candidates.set(next, candidate);
        }
      }
    }

    const nextFrontier: string[] = [];
    let nodeTruncated = false;
    for (const targetId of [...candidates.keys()].sort(compareCodeUnits)) {
      if (!budget.counted.has(targetId) && budget.counted.size >= options.maxTraversalNodes) {
        nodeTruncated = true;
        break;
      }
      best.set(targetId, candidates.get(targetId) as Best);
      budget.counted.add(targetId);
      nextFrontier.push(targetId);
    }
    if (nodeTruncated) {
      return { best, truncatedByDepth: false, nodeTruncated: true };
    }
    frontier = nextFrontier.sort(compareCodeUnits);
    depth += 1;
  }

  if (frontier.length > 0 && depth >= options.maxDepth) {
    truncatedByDepth = frontier.some((nodeId) =>
      (reverse.get(nodeId) ?? []).some(
        (edge) => allowed(edge.certainty) && !best.has(edge.fromId),
      ),
    );
  }
  return { best, truncatedByDepth, nodeTruncated: false };
}

const EDGE_EVIDENCE_KIND: Record<DependencyEdge["kind"], EvidenceKind> = {
  import: "import-specifier",
  "type-import": "import-specifier",
  "dynamic-import": "import-specifier",
  require: "import-specifier",
  "re-export": "export-declaration",
  reference: "symbol-reference",
  "symbol-reference": "symbol-reference",
  call: "call-expression",
  "type-reference": "type-reference",
  "package-dep": "package-dependency",
};

/** Evidence records for a set of edges (deduped by evidence id, sorted). */
export function buildEvidenceForEdges(
  edges: readonly DependencyEdge[],
  artifacts: AnalysisArtifacts,
): Evidence[] {
  const nodes = buildNodeMap(artifacts);
  const byId = new Map<string, Evidence>();
  for (const edge of edges) {
    if (!nodes.has(edge.fromId) || !nodes.has(edge.toId)) continue;
    const evidence = toEvidence(edge, nodes);
    byId.set(evidence.id, evidence);
  }
  return [...byId.values()].sort((a, b) => compareCodeUnits(a.id, b.id));
}

function toEvidence(edge: DependencyEdge, nodes: ReadonlyMap<string, NodeInfo>): Evidence {
  const from = nodes.get(edge.fromId) as NodeInfo;
  return {
    id: evidenceId(edge.id),
    kind: EDGE_EVIDENCE_KIND[edge.kind],
    filePath: from.path,
    edgeId: edge.id,
    certainty: edge.certainty,
    confidence: edge.confidence,
    ...(edge.spanStart !== undefined ? { spanStart: edge.spanStart } : {}),
    ...(edge.spanEnd !== undefined ? { spanEnd: edge.spanEnd } : {}),
    ...(edge.specifier !== undefined ? { specifier: edge.specifier } : {}),
  };
}

type PassKind = "scored" | "inferred" | "unknown";

function classify(
  node: NodeInfo,
  depth: number,
  pass: PassKind,
  entryPoints: ReadonlySet<string>,
): ImpactFinding["classification"] {
  if (pass === "unknown") return "unknown";
  if (node.isTest) return "test-only";
  const isEntry = entryPoints.has(node.path);
  if (isEntry && (node.type === "file" || node.exported)) return "public-surface";
  return depth === 1 ? "direct" : "transitive";
}

/**
 * Traverse reverse dependencies from `seedIds` over `artifacts`.
 * Seeds themselves never become findings and are never replaced by paths.
 */
export function traverseImpact(
  artifacts: AnalysisArtifacts,
  seedIds: readonly string[],
  options: ImpactOptions = {},
): ImpactResult {
  const resolved = resolveImpactOptions(options);
  const nodes = buildNodeMap(artifacts);
  const reverse = buildReverseIndex(artifacts);
  const seeds = [...new Set(seedIds.filter((id) => nodes.has(id)))].sort(compareCodeUnits);
  const budget = { counted: new Set<string>() };

  const findings: ImpactFinding[] = [];
  const evidenceById = new Map<string, Evidence>();
  const edgeById = new Map<string, DependencyEdge>();
  for (const edge of artifacts.edges) edgeById.set(edge.id, edge);

  const emit = (
    best: ReadonlyMap<string, Best>,
    pass: PassKind,
    include: (nodeId: string) => boolean,
  ): void => {
    for (const [targetId, entry] of best) {
      if (entry.depth === 0 || !include(targetId)) continue;
      const node = nodes.get(targetId) as NodeInfo;
      const classification = classify(node, entry.depth, pass, resolved.entryPoints);
      const evidenceRefs = entry.path.map((edgeId) => {
        const evidence = toEvidence(edgeById.get(edgeId) as DependencyEdge, nodes);
        evidenceById.set(evidence.id, evidence);
        return evidence.id;
      });
      findings.push({
        id: impactFindingId(node.type, targetId, classification, entry.depth, entry.path),
        targetType: node.type,
        targetId,
        targetPath: node.path,
        classification,
        depth: entry.depth,
        certainty: pass === "unknown" ? "unknown" : rankToCertainty(entry.weakestRank),
        confidence: pass === "unknown" ? 0 : entry.bottleneck,
        seedId: entry.seedId,
        evidencePath: [...entry.path],
        evidenceRefs,
      });
    }
  };

  const truncatedReasons = new Set<string>();
  // Phase 7 (ADR-034 R-C): scope-excluded manifests are partial by
  // construction (include/exclude dropped would-be-scanned entries).
  if (artifacts.gaps.some((gap) => gap.code === "scope-excluded")) {
    truncatedReasons.add("scope-excluded");
  }

  const scored = runPass(
    seeds,
    (c) => c === "confirmed" || c === "probable",
    reverse,
    resolved,
    budget,
  );
  if (scored.nodeTruncated) {
    truncatedReasons.add("max-traversal-nodes");
  }
  if (scored.truncatedByDepth) truncatedReasons.add("max-depth");
  emit(scored.best, "scored", () => true);

  const inferred = runPass(
    seeds,
    (c) => c !== "unknown",
    reverse,
    resolved,
    budget,
  );
  if (inferred.nodeTruncated) {
    truncatedReasons.add("max-traversal-nodes");
  }
  if (inferred.truncatedByDepth) truncatedReasons.add("max-depth");
  emit(inferred.best, "inferred", (id) => !scored.best.has(id));

  const unknown = runPass(seeds, (c) => c === "unknown", reverse, resolved, budget);
  if (unknown.nodeTruncated) {
    truncatedReasons.add("max-traversal-nodes");
  }
  if (unknown.truncatedByDepth) truncatedReasons.add("max-depth");
  emit(
    unknown.best,
    "unknown",
    (id) => !scored.best.has(id) && !inferred.best.has(id),
  );

  findings.sort(
    (a, b) =>
      compareCodeUnits(a.targetPath, b.targetPath) ||
      compareCodeUnits(a.targetType, b.targetType) ||
      compareCodeUnits(a.targetId, b.targetId) ||
      compareCodeUnits(a.classification, b.classification),
  );
  const evidence = [...evidenceById.values()].sort((a, b) => compareCodeUnits(a.id, b.id));

  const gaps: AnalysisGap[] = [];
  // Unknown edges seen from scored-visited nodes are skipped, never scored.
  const unknownEdges = new Set<string>();
  for (const nodeId of scored.best.keys()) {
    for (const edge of reverse.get(nodeId) ?? []) {
      if (edge.certainty === "unknown") unknownEdges.add(edge.id);
    }
  }
  if (unknownEdges.size > 0) {
    gaps.push({
      code: "unknown-edge",
      detail: "unknown-edge-skipped",
      count: unknownEdges.size,
    });
  }
  for (const reason of [...truncatedReasons].sort(compareCodeUnits)) {
    gaps.push({ code: "traversal-truncated", detail: reason, count: 1 });
  }
  gaps.sort(
    (a, b) =>
      compareCodeUnits(a.code, b.code) ||
      compareCodeUnits(a.filePath ?? "", b.filePath ?? "") ||
      compareCodeUnits(a.detail, b.detail),
  );

  return {
    findings,
    evidence,
    gaps,
    stats: {
      seedCount: seeds.length,
      visitedNodes: budget.counted.size,
      findingCount: findings.length,
      partial: truncatedReasons.size > 0,
    },
  };
}

/** Changed head nodes that seed impact traversal (see module doc). */
export function selectImpactSeeds(
  artifacts: AnalysisArtifacts,
  changeSet: GitChangeSet,
  symbolChanges: readonly SymbolChange[],
): string[] {
  const seeds = new Set<string>();
  const symbolIds = new Set(artifacts.symbols.map((s) => s.id));
  for (const change of symbolChanges) {
    if (change.newSymbolId !== undefined && symbolIds.has(change.newSymbolId)) {
      seeds.add(change.newSymbolId);
    }
  }
  const fileByPath = new Map(artifacts.files.map((f: FileNode) => [f.path, f] as const));
  for (const file of changeSet.files) {
    if (file.kind === "mode-only") continue;
    const display = file.newPath?.display;
    if (display === undefined) continue;
    const node = fileByPath.get(display);
    if (node !== undefined) seeds.add(node.id);
  }
  return [...seeds].sort(compareCodeUnits);
}

const ENTRY_EXTENSIONS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".d.ts"];

/**
 * Package entry-point file paths (manifest-relative) from `package.json`
 * `main`/`module`/`types`/`typings`/`exports` fields in a head manifest.
 * Unparseable package files are ignored (analyzer gaps already cover them).
 */
export function collectEntryPointPaths(manifest: ScanManifest): Set<string> {
  const manifestPaths = new Set(manifest.files.map((f) => f.path));
  const entries = new Set<string>();
  const collectStrings = (value: unknown, out: string[]): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
    else if (typeof value === "object" && value !== null) {
      Object.values(value).forEach((v) => collectStrings(v, out));
    }
  };

  for (const file of manifest.files) {
    const parts = file.path.split("/");
    if (parts[parts.length - 1] !== "package.json") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content) as unknown;
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    const candidates: string[] = [];
    for (const field of ["main", "module", "types", "typings", "exports"]) {
      collectStrings(record[field], candidates);
    }
    const dir = parts.slice(0, -1).join("/");
    for (const candidate of candidates) {
      // Bare-relative (`dist/main.js`) and `./`-relative values are both
      // package-relative; absolute paths, protocols, and `#imports` are not.
      if (
        candidate.startsWith("/") ||
        candidate.startsWith("#") ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(candidate)
      ) {
        continue;
      }
      const joined = dir === "" ? candidate : `${dir}/${candidate}`;
      const segments: string[] = [];
      let escapes = false;
      for (const segment of joined.replaceAll("\\", "/").split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
          if (segments.length === 0) escapes = true;
          else segments.pop();
          continue;
        }
        segments.push(segment);
      }
      if (escapes) continue;
      const normalized = segments.join("/");
      for (const ext of ENTRY_EXTENSIONS) {
        if (manifestPaths.has(normalized + ext)) entries.add(normalized + ext);
      }
      for (const ext of ENTRY_EXTENSIONS) {
        if (ext === "") continue;
        const indexPath = `${normalized}/index${ext}`;
        if (manifestPaths.has(indexPath)) entries.add(indexPath);
      }
    }
  }
  return entries;
}

/** Seed selection + traversal over one change analysis (engine entry point). */
export function computeImpact(
  artifacts: AnalysisArtifacts,
  changeSet: GitChangeSet,
  symbolChanges: readonly SymbolChange[],
  options: ImpactOptions = {},
): ImpactResult {
  const seeds = selectImpactSeeds(artifacts, changeSet, symbolChanges);
  return traverseImpact(artifacts, seeds, options);
}
