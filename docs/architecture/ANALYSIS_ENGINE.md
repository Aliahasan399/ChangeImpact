# Analysis Engine — ChangeImpact

Status: Phase 0 design  
Scope: JavaScript/TypeScript, static analysis only  
Related: [DATA_MODEL.md](DATA_MODEL.md), [SECURITY.md](SECURITY.md)

## 1. Design stance

The engine answers: **"Given snapshot S and change set C, which nodes may be affected, why, how confident are we, and what evidence supports that?"**

It does not answer: "what will execute at runtime?" Static imports do not prove execution. Every user-facing statement must preserve that distinction.

Hard rules:

1. The AI layer cannot create, remove, or re-rank findings.
2. Every edge and finding carries provenance.
3. Unresolved relationships are reported as gaps, never dropped silently.
4. Output is deterministic for identical inputs and engine version.

### 1.1 Phase boundaries

This document describes the full engine, but implementation is staged. **Phase 1 is repository intelligence only** and stops after graph construction and deterministic JSON serialization. It does not resolve Git snapshots, parse diffs, traverse impact, map tests, score risk, call AI, or persist to a database.

| Stage | First implemented |
| --- | --- |
| safe file discovery | Phase 1 |
| JS/TS project loading | Phase 1 |
| imports/exports + symbol graph | Phase 1 |
| deterministic graph JSON + golden tests | Phase 1 |
| Git snapshot + diff + changed-symbol mapping | Phase 2 |
| reverse traversal + findings + evidence paths | Phase 3 |
| test recommendations + risk model | Phase 4 |
| AI explanations | Phase 5 |
| API/dashboard/queue/persistence | Phases 6/8 |

Phase 1 may classify test files as metadata, but it does not build test-to-code recommendations or coverage mapping.

## 2. Pipeline overview

```
resolve snapshot
  → discover files
  → load project(s)
  → extract files/symbols/edges/tests
  → build graphs
  → parse diff
  → map changes to symbols
  → traverse reverse graph
  → map tests
  → score risk
  → assemble findings + gaps
  → validate report schema
  → serialize (deterministic)
```

Each stage returns a plain serializable artifact with a stage version. Stage failures produce a typed `AnalysisError` with a code and whether the run is partial.

**Phase 1 starts at `discover files` and stops after `build graphs` + JSON serialization.** Snapshot resolution and every stage after graph construction are later phases (see §1.1).

## 3. Repository scanning

**Ownership:** repository scanning belongs to `@changeimpact/repo-intel`, not `@changeimpact/core` and not the TypeScript parser. `repo-intel` owns path safety, ignore rules, file enumeration, language classification, test-file classification, binary/size caps, and the scan manifest. `@changeimpact/analyzer-ts` consumes that manifest and owns tsconfig/project loading, AST parsing, symbol extraction, module resolution, and graph construction. `core` owns only types and pure algorithms, with no filesystem or process access.

Inputs: canonical repository root, ignore rules, config overrides.

Rules:

- Resolve `realpath` and reject the run if the root is a symlink target outside the registered root.
- Enumerate with a bounded walker; do not follow directory symlinks.
- Default ignores: `.git`, `node_modules`, `.pnpm-store`, `dist`, `build`, `out`, `coverage`, `.next`, `.turbo`, `vendor`, `.venv`, `__pycache__`.
- Honor `.gitignore` and an optional `.changeimpactignore`; caps always win.
- Detect language by extension and, for `.js`, by nearest `package.json` `"type"`.
- Detect binaries by NUL byte in the first 8 KB; skip with a gap record.
- Default caps (configurable, hard maximum enforced):
  - `maxFiles`: 20,000
  - `maxDirectories`: 50,000
  - `maxEntries`: 200,000 visited files/directories
  - `maxFileBytes`: 2 MiB
  - `maxTotalBytes`: 500 MiB
  - `maxDepth`: 32
  - `maxParseMs`: 10 min (not yet enforced in Phase 1)
  - `maxTraversalNodes`: 50,000 (Phase 3)

Unsupported file types are counted, not parsed; they appear in `gaps.unsupportedFiles`.

## 4. Project loading (TypeScript)

Use the TypeScript 6.x compiler API directly (ADR-002), with a manifest allowlist compiler host (ADR-021). `ts-morph` is not used in Phase 1 because it can lazily read imports outside the scan manifest. It remains a later option only if the allowlist can be preserved.

Loading strategy:

1. Find the nearest `tsconfig.json` for each root; support solution-style configs and project references.
2. For files outside any project, synthesize a project with `allowJs`, `checkJs: false`, `moduleResolution: bundler`, and repo-relative `baseUrl` disabled (paths resolved explicitly).
3. Build one `ts.Program` per project; reuse a single `ts.Symbol` identity space within a program.
4. Read compiler options without mutating them; force `noEmit: true`, `skipLibCheck: true`, `incremental: false` for analysis.
5. Never run `tsc` as a child process; no build output is produced.

Known limitations (reported as gaps):

- Phase 1 applies one root `tsconfig` to the manifest; per-package configs and solution-style project references are deferred (ADR-022).
- Generated code and build-time transforms are not modeled.
- `paths`/`exports` resolution differences between bundlers and Node are approximated by TypeScript resolution; unresolved specifiers are `probable`/`unknown`, not `confirmed`.
- Decorators/DI/framework conventions are not interpreted in MVP.

## 5. File graph

### 5.1 Nodes

- `FileNode`: `{ id, path, language, contentHash, loc, isTest, packageName?, projectId }`
- `PackageNode` (monorepo): `{ id, name, version, rootPath, entryPoints }`
- IDs are deterministic: `file:<posix-relative-path>`, `pkg:<name>`.

### 5.2 Edges

Extract from:

| Syntax | Edge kind | Certainty |
| --- | --- | --- |
| `import ... from "x"` | `import` | confirmed if resolved; probable if literal-but-unresolved |
| `export ... from "x"` | `re-export` | same |
| `import type` | `type-import` | same; marked type-only |
| `import("x")` with literal | `dynamic-import` | probable |
| `require("x")` with literal | `require` | probable |
| `import("expr")` / `require(expr)` | none | gap: `dynamic-specifier` |
| `/// <reference path>` | `reference` | probable |
| package.json `dependencies` | `package-dep` | confirmed (declared, not used) |

Do **not** attempt to resolve aliases or re-exports with regex heuristics when the compiler can resolve them. If the compiler cannot resolve, record the literal specifier and mark it.

### 5.3 Resolution

- Use `ts.resolveModuleName` with the project's compiler options and a module resolution host.
- Normalize Windows paths to POSIX for IDs and reports.
- External packages: create `PackageNode` edges only when the package is part of the workspace; otherwise record a boundary edge `external:<name>` (not traversed for impact).
- Workspace packages: resolve via `package.json` `exports`/`main`/`types` when present; otherwise mark `probable`.

## 6. Symbol graph

### 6.1 Symbol extraction

Declarations: function, class, interface, type alias, enum, namespace, variable/const, method, property, accessor, parameter (only for signatures), export assignment.

`SymbolNode` fields:

```
id            deterministic: symbol:<fileId>#<qualifiedName>@<startOffset>:<kind>
fileId
name
qualifiedName (container chain)
kind
exported      boolean
defaultExport boolean
start/end     line/column (1-based, UTF-16 columns)
signatureHash hash of normalized signature text
bodyHash      hash of normalized body text
```

Normalization for hashes: strip comments and whitespace; keep identifiers and literals; do not type-check.

### 6.2 Reference edges

For each identifier-like node in a file:

1. `checker.getSymbolAtLocation(node)`.
2. Follow aliases to the declaration symbol.
3. Resolve declaration to a `SymbolNode` in the same program.
4. If the reference is inside a function/method body, attribute the edge to the enclosing symbol; otherwise to the file.
5. Create `symbol-reference` edge from referencing symbol → declared symbol, with source span.
6. For calls, additionally record `call` kind when the node is a call expression callee.
7. Type positions produce `type-reference` (marked, lower weight for runtime impact).

Performance: `getSymbolAtLocation` is the expensive step. Phase 1 starts correct; Phase 3 adds a cache keyed by `(file hash, node position, project version)`. If a file exceeds a node budget, skip body references for that file and record a `reference-analysis-truncated` gap.

### 6.3 What this graph does not prove

- That an imported symbol is called at runtime.
- That a call dispatches to a particular implementation (interfaces, DI, dynamic dispatch).
- That a string-built module path resolves.
- That an external package's behavior matches its types.

These are labeled in `certainty` and, where applicable, `gaps`.

## 7. Change analysis

### 7.1 Git invocation

All Git commands are executed with:

```
git -c core.hooksPath= -c diff.external= -c diff.<driver>.command= \
    --no-pager --no-ext-diff --no-textconv <command>
```

Plus `--no-optional-locks`, sanitized env (`GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`), and a timeout. Never run `checkout`, `reset`, `clean`, or hooks.

### 7.2 Snapshot identity

```
snapshotId = sha256(commitSha + dirtyFlag + sorted(filePath + contentHash) + analyzerVersion)
```

This makes a snapshot reproducible even with uncommitted changes.

### 7.3 Diff parsing

Commands:

```
git diff --name-status -z --find-renames=50% <base>...<head>
git diff --unified=0 --no-color --no-ext-diff --no-textconv <base>...<head> -- <paths>
```

Parse unified hunks ourselves (small, testable parser) rather than adding a dependency initially.

`Change` record:

```
filePath, oldPath?, changeType (added|deleted|modified|renamed),
hunks[{oldStart,oldLines,newStart,newLines}],
oldContentHash?, newContentHash?
```

### 7.4 Mapping hunks to symbols

For modified files, parse both sides (base content via `git show <base>:<path>`; head from disk or `git show`):

1. Determine symbols whose ranges intersect any hunk on either side.
2. Classify:
   - `symbol-added` / `symbol-deleted`
   - `signature-changed` (signature node range intersects; parameters/return/type changed)
   - `export-changed` (export modifier/declaration/export list intersects)
   - `body-changed`
   - `file-level` fallback when no symbol range intersects.
3. If a file is renamed, match symbols by `(qualifiedName, kind, signatureHash)`; unmatched symbols become delete+add.
4. If a symbol's body hash is unchanged, do not emit a body change even if whitespace shifted.
5. Comment-only hunks are `comment-only`; they do not seed impact unless configured.

Changed symbol IDs are the seeds for impact traversal. File-level changes seed the file node.

## 8. Impact traversal

### 8.1 Graph direction

Store forward edges (dependent → dependency). Impact uses the **reverse** adjacency (dependency → dependents). Build reverse indexes once per graph.

### 8.2 Algorithm

Deterministic level-by-level BFS per seed set, selecting one representative path per reached node:

```
best[seed] = { depth: 0, bottleneck: 1.0, path: [] }
frontier = sorted(seeds)
depth = 0
while frontier not empty and depth < maxDepth:
  nextFrontier = []
  for node in sorted(frontier):
    for edge in reverseEdges(node) sorted by edgeId:
      if edge.certainty == unknown: record gap; continue
      next = edge.from
      candidateDepth = depth + 1
      candidateBottleneck = min(best[node].bottleneck, edge.confidence)
      candidatePath = best[node].path + [edge.id]
      if next not reached:
        best[next] = candidate
        nextFrontier.push(next)
      else if candidateDepth == best[next].depth:
        if candidateBottleneck > best[next].bottleneck:
          best[next] = candidate
        else if candidateBottleneck == best[next].bottleneck:
          if lexicographicCompare(candidatePath, best[next].path) < 0:
            best[next] = candidate
  frontier = uniqueSorted(nextFrontier)
  depth += 1
```

Path-selection order (deterministic):

1. **Shortest path first** by number of edges (BFS depth).
2. **Equal length:** prefer the path with the **highest minimum edge confidence** (bottleneck).
3. **Equal bottleneck:** prefer the **lexicographically smallest ordered edge-ID sequence**.
4. Seeds have depth 0 and confidence 1.0; a seed is never replaced by a path.

Additional rules:

- Cycle-safe: a node is finalized at its first (shortest) depth; equal-depth improvements are allowed only before the level completes.
- `maxDepth` default 8; `maxTraversalNodes` default 50,000. Reaching either limit emits `traversal-truncated`; results are labeled partial.
- Seeds that are tests produce `test-impact` findings, not production risk.
- Traversal uses only `confirmed` and `probable` edges for scored findings. `inferred` edges are evaluated in a separate labeled pass, never merged into confirmed counts.

### 8.2.1 Alternative evidence paths

Only the selected primary path is retained in v1. The engine may encounter other shortest paths of equal quality during traversal, but after the deterministic selection above they are discarded. Rationale:

- One path keeps the report bounded, deterministic, and cheap to validate.
- Retaining alternatives would multiply evidence rows for highly connected nodes (barrels, shared utilities).
- The selected path is sufficient to audit the finding; alternate-path retention can be added as an explicit schema field (`alternatePaths`, capped) if user research shows a need.

Findings do not claim that the selected path is the only path, and the report must not imply exclusivity. A future `pathCount` field may record how many equal-best paths existed without storing them.

### 8.3 Classifications

| Classification | Meaning |
| --- | --- |
| `direct` | depth 1 dependent of a changed node |
| `transitive` | depth ≥ 2 |
| `public-surface` | dependent is exported from a package entry point |
| `test-only` | only reached through test files |
| `unknown` | reachable only through unresolved/dynamic edges (listed, not scored) |

### 8.4 What counts as "affected"

A node is reported if it is reachable through at least one edge with certainty `confirmed` or `probable`. `inferred` edges may add a separate low-confidence finding, clearly labeled, and never inflate the confirmed count. `unknown` edges never create a scored finding.

## 9. Confidence model

Each edge and finding has:

- `certainty`: `confirmed | probable | inferred | unknown`
- `confidence`: number 0–1 with a documented rubric.

Rubric:

| Situation | Certainty | Confidence |
| --- | --- | --- |
| Compiler-resolved declaration reference, same project | confirmed | 0.95–1.0 |
| Resolved import with literal specifier, type info unavailable | probable | 0.75–0.9 |
| Literal specifier unresolved but path matches a known file | probable | 0.6–0.75 |
| Path alias resolved by config | confirmed | 0.9 |
| Naming/convention heuristic | inferred | 0.4–0.6 |
| Historical co-change only | inferred | 0.3–0.5 |
| Dynamic/unresolved | unknown | no score |

Finding confidence is the **minimum** edge confidence along the selected evidence path defined in §8.2 (bottleneck), never an average. This prevents a strong first hop from hiding a weak second hop. The confidence shown is the confidence of the retained path, not a claim about every possible path.

## 10. Test intelligence

### 10.1 Test discovery

A file is a test if any of:

- Path matches `**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}`
- Path is under `__tests__/`, `test/`, `tests/`
- It imports a known test framework (`vitest`, `@jest/globals`, `mocha`, `node:test`, `playwright/test`) and declares a test/suite call.

Framework detection informs reporting; execution is out of scope.

### 10.2 Test-to-code mapping

| Tier | Method | Confidence |
| --- | --- | --- |
| 1 | Test file statically imports the affected file/symbol | 0.95 |
| 2 | Test path convention maps to source path | 0.7 |
| 3 | Coverage report (external input) maps line hits to tests | 0.85–0.95 |
| 4 | Historical co-change between test and source | 0.4 |

Recommendation rank: tier, then graph distance, then test path. Emit `test-gap` findings for affected nodes with no tier 1–2 mapping.

### 10.3 Coverage input (Phase 4)

Accept a coverage JSON artifact (Istanbul/V8 format) as an optional input; never execute tests. Validate schema, cap size, map covered lines to symbols, and label the source as runtime-observed.

## 11. Risk model

> **Status: PROVISIONAL design.** Risk scoring is implemented in Phase 4, never in Phase 1. Phase 1 reports structural facts (files, symbols, edges, gaps) and must not emit a risk score, band, or risk factor.

### 11.0 Scope of a risk calculation

- **Per finding:** each `ImpactFinding` for a concrete target receives at most one `RiskAssessment` (score, band, factors). This is the only scored unit in v1.
- **Per analysis:** the run summary may aggregate finding counts and bands (for example, "3 high, 7 medium"), but there is **no single repository or change-set risk score** in v1. Aggregates are counts, not another model output.
- **Per evidence path:** confidence is path-derived; risk uses the finding's selected path plus change/fan-in/test factors. Do not multiply path confidence into the risk score until calibration is defined.

### 11.1 Formula

```
score = round(100 × Σ (weight_i × factor_i))
```

**Provisional weights** (must be calibrated against the Phase 4 fixture corpus before release):

| Factor | Weight | Definition |
| --- | --- | --- |
| `changeSeverity` | 0.28 | Max severity of the seeding change (table below) |
| `fanIn` | 0.22 | `log1p(directDependents) / log1p(cap)` normalized |
| `transitiveReach` | 0.18 | `log1p(reachableNodes) / log1p(cap)` normalized |
| `testGap` | 0.17 | 1 if no test covers the finding, 0.5 if weak mapping, 0 otherwise |
| `publicSurface` | 0.10 | 1 if exported through a package entry/route boundary |
| `historicalChurn` | 0.05 | Optional; recent change frequency normalized |

If `historicalChurn` is unavailable, its weight is redistributed proportionally to the other factors and the report states `model: reduced`.

Change severity:

| Change | Severity |
| --- | --- |
| Delete exported symbol | 1.0 |
| Signature change on exported symbol | 0.9 |
| Remove export | 0.85 |
| Signature change internal | 0.6 |
| Body change exported | 0.5 |
| Body change internal | 0.3 |
| Additive export | 0.25 |
| Comment/format only | 0.05 |
| Test-only | 0.1 |

Bands: low 0–24, medium 25–49, high 50–74, critical 75–100.

### 11.2 Explainability contract

Every `RiskAssessment` stores:

```
score, band, modelVersion,
factors: [{ id, rawValue, normalized, weight, contribution, evidenceIds[] }]
```

No score may exist without at least one evidence ID. The UI/CLI must be able to show the arithmetic.

### 11.3 What risk is not

- Not a probability of failure.
- Not a security severity.
- Not comparable across repositories without calibration.
- Not AI-generated.

Document this in report headers.

### 11.4 Unresolved normalization and calibration questions

These must be resolved and recorded before Phase 4 ships:

1. **Fan-in cap:** what direct-dependent count maps to 1.0? Fixed cap (e.g., 50) or percentile within the repository?
2. **Reach cap:** same question for transitive reach; percentiles are repository-relative and reduce cross-repo comparability.
3. **Zero dependents:** a changed leaf with no dependents should not automatically score low if it is a public export; how should `publicSurface` interact with zero reach?
4. **Test-gap input:** should a finding with no tests at all score differently from one with only weak (tier 3–4) mappings? Current placeholder is 1.0 vs 0.5.
5. **Public-surface definition:** package entry, exported symbol, HTTP route, or all three? Route detection is deferred, so v1 may only use package entries.
6. **Historical churn:** source (commit count, recency-weighted, code churn), window size, and behavior when history is shallow or unavailable.
7. **Weight calibration method:** fixture-labeled expected bands vs expert ranking vs both; how to avoid overfitting a small corpus.
8. **Band thresholds:** fixed 25-point bands vs calibrated cut points; stability across repositories.
9. **Reduced model:** exact redistribution rule when optional factors are missing (proportional vs renormalized fixed weights).
10. **Rounding:** factor contribution rounding order and tolerance for golden arithmetic tests.

Until these are resolved, risk remains provisional, versioned as `risk-model/0.x`, and must not be presented as a probability or a cross-repository benchmark.

## 12. Gaps and unknowns

Gap codes (initial):

| Code | Cause |
| --- | --- |
| `dynamic-specifier` | import/require argument not a string literal |
| `unresolved-module` | compiler could not resolve an internal specifier |
| `unsupported-file` | extension/language not supported (aggregated by extension) |
| `binary-file` | NUL byte detected; file not parsed |
| `file-too-large` | exceeded `maxFileBytes`; file skipped |
| `scan-depth-limit` | directory depth exceeded `maxDepth` |
| `scan-error` | a directory/file could not be read |
| `symlink-skipped` | symlink/junction/reparse point was not followed |
| `path-escape` | a real path resolved outside the repository root |
| `package-json-error` | package.json could not be parsed |
| `project-load-error` | tsconfig/project options could not be loaded |
| `parse-error` | TypeScript reported syntax diagnostics |
| `file-not-in-manifest` | module resolved inside the root but its file was excluded/unscanned |
| `reference-analysis-truncated` | per-file identifier budget hit |
| `symbol-limit` | symbol extraction budget hit |
| `edge-limit` | graph edge budget hit |
| `gap-limit` | additional gaps were omitted after the gap cap |
| `traversal-truncated` | depth/node impact limit hit (Phase 3) |
| `git-error` | Git command failed (Phase 2) |
| `dirty-worktree` | analyzed working tree, not a commit (Phase 2) |

`maxFiles` and `maxTotalBytes` are hard failures (`E_LIMIT_EXCEEDED`) rather than gaps, so an incomplete manifest is never mistaken for a complete scan. Per-file caps produce gaps.

Reports show gaps prominently and include counts in the summary. A run with gaps is `complete-with-gaps`, not silently complete.

## 13. Determinism

- Sort files by POSIX path, symbols by `(file, startOffset, kind, name)`, edges by `(from, to, kind, span)`, findings by `(riskScore desc, targetId)`, evidence by ID.
- No timestamps, hostnames, absolute paths, or random IDs inside the hashed report model.
- IDs derive from content/paths, not database sequences.
- JSON serialization uses a stable key order (schema-defined), 2-space indent for files.
- Golden tests assert byte equality.
- AI text is stored outside the deterministic report hash and flagged `nonDeterministic: true`.

## 14. Error handling

Typed errors with codes:

- `E_REPO_INVALID`, `E_REPO_NOT_GIT`, `E_PATH_ESCAPE`, `E_BASE_NOT_FOUND`
- `E_PROJECT_LOAD`, `E_PARSE`, `E_LIMIT_EXCEEDED`, `E_GIT`, `E_CANCELLED`
- `E_SCHEMA`, `E_AI_CONSENT_REQUIRED`, `E_AI_PROVIDER`

Rule: fail the stage with a code, or succeed with explicit gaps. Never return partial data labeled complete.

## 15. Performance strategy

1. Parse files once per program; reuse ASTs across graph and diff mapping.
2. Build reverse adjacency once; avoid per-seed graph clones.
3. Cache `(fileHash, compilerOptionsHash)` → imports/symbols.
4. Defer full reference extraction for files outside the reverse-reachable subgraph if a two-pass mode is enabled (Phase 3 optimization), with a documented risk of missing edges.
5. Worker threads for parsing projects in parallel (Phase 8), keeping deterministic merge order.

Targets and budgets are validated in Phase 3; numbers in the PRD are provisional.

## 16. Validation strategy

- Unit tests for every edge kind, change classification, confidence rule, and risk factor.
- Fixture repositories covering:
  - path aliases + `exports` maps
  - re-exports and barrel files
  - type-only imports
  - CommonJS `require`
  - literal and computed dynamic imports
  - circular dependencies
  - renamed files/symbols
  - monorepo workspace packages
  - test conventions and uncovered modules
  - JSX/TSX
- Golden report tests for determinism.
- Property tests: traversal terminates, reverse edges mirror forward edges, the selected path is always a shortest path, and its bottleneck is ≥ any other shortest path's bottleneck.
- Path-selection tests: equal-length paths choose the higher-bottleneck path; equal-bottleneck paths choose the lexicographically smallest edge-ID sequence; alternative paths are not persisted.
- Security tests: symlink escape, malicious `.git/config` ext-diff/textconv, oversized/binary files.
