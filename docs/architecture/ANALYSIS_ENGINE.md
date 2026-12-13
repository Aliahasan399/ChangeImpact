# Analysis Engine — ChangeImpact

Status: living architecture record — Phases 1–4 implemented (Phase 4 under ADR-031)  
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

**Manifest-backed host (Milestone 2.3 Stage 1):** `createAllowlistHost` validates the complete manifest before constructing any host state. It rejects empty, NUL-containing, absolute/drive/UNC, dot-segment, Windows-invalid, platform-canonical-duplicate, and file/directory-prefix paths with the existing `E_PATH_ESCAPE` error. Compiler-path aliases created by backslashes are normalized consistently and collisions are rejected. A repository root equal to or nested inside the TypeScript library directory is rejected with `E_REPO_INVALID`. It derives repository directory structure, repository file listings, and realpath from the validated manifest file set. A directory exists in the host view only when it is the manifest root or an ancestor of a manifest file; requests outside that root return no repository entries. `getDirectories` returns only manifest-backed child names, sorted by code unit; `readDirectory` delegates include/exclude/extension/depth matching to the pinned TypeScript `matchFiles` implementation over a virtual manifest-backed file system, restricted to directories inside the root, and never enumerates the live repository. It does not make tsconfig include/exclude drive analysis: program root names remain explicit; `directoryExists` consults the derived index; `realpath` returns the normalized manifest path without querying live aliases. Repository file content remains allowlisted to manifest entries. TypeScript's own library directory is served by the system host only when the repository root is not inside it; it is a separate trusted toolchain boundary. This makes repository resolution independent of live directory enumeration; it does not yet virtualize repository file content beyond the captured manifest.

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

## 7. Change analysis (Phase 2 design; see ADR-023–ADR-030)

**Implementation status (Stage 3 + Stage 4):** the commit-to-commit path is implemented end-to-end. `@changeimpact/engine` exposes `runChangeAnalysis({ root, base, head, comparison?, gitConfig?, scanConfig?, gitExecutable? })`, which validates config (Git + scan schemas, incl. `maxTotalBlobBytes`), opens the repository through git-intel, resolves the effective base (direct or three-dot merge-base via `selectEffectiveBase`), builds base/head commit snapshots (ADR-025 `snapshotId`), obtains span-retaining raw diff (T1), classifies and preflights (T5/T3), enforces per-side and aggregate blob budgets (T4/T5), streams the bounded `diff-pairs` patch feed through the shared settlement core (T0/T5), parses and bijectively validates patch sections (T6), assembles the canonical `GitChangeSet` (T7/§25–§27), and composes `analysisId` from exactly the ADR-025 inputs (git-config hash over comparison/thresholds/copies/exclude; effective-limits hash over the five content-affecting limits; analyzer/git-intel versions; recorded Git version; report schema `1.0`). Any stage failure propagates its typed error with no partial result; expected incompleteness is represented as gaps. Since Stage 4, the entry point also performs the remaining Phase 2 stages: changed-symbol mapping (§7.5, M2-4 — same-path/rename pairing over virtual base/head artifacts, exposed as `symbolChanges`/`symbolMappingGaps`), ADR-025 working-tree capture with before/after consistency retries for `head: "WORKING_TREE"` (M2-5; worktree files carry no hunks yet, so their symbol changes are empty by construction), and virtual scanning (M2-6 — commit snapshots via `scanVirtualFiles` over tree blobs with declared-size oversize sentinels, analyzed on both sides; manifests/artifacts and the content-affecting `effectiveLimits` are exposed additively on the result without changing `GitChangeSet`/`analysisId`). M2-7 adds the strict `change-report@1.0` builder/serializer in `@changeimpact/report` (change-centric top-level gaps: assembled change-set gaps plus mapping gaps) and the thin `changes` CLI command; Fixture Repo C provides the golden report (normalizing only `analysisId`/`gitVersion`/`repositoryId`, with reproducible commit OIDs from pinned author/committer dates).

### 7.1 Git invocation

Git access belongs solely to `@changeimpact/git-intel`. The runner builds argv in three explicit layers (ADR-024):

1. **Global options on every call:** `-c core.hooksPath=`, `-c core.pager=`, `-c pager.diff=false`, `-c core.fsmonitor=false`, `--no-pager`, `--no-optional-locks`.
2. **Environment sanitization:** force `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`; unset `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG`, `GIT_CONFIG_COUNT`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_TRACE*`; sandbox `HOME`/`XDG_CONFIG_HOME`.
3. **Subcommand-specific options only where valid:** `diff` alone receives `--no-ext-diff`, `--no-textconv`, `--unified=0`, `--no-color`, `--raw -z`, `--find-renames=50%`, optional `--find-copies=80%`; `ls-tree` uses `-r -z --long`; `status` uses `--porcelain=v1 -z --untracked-files=all|no`; `cat-file`, `rev-parse`, `merge-base`, `for-each-ref`, and `version` use only their own options. Stage 3 (ADR-030 §§4–6, 11) adds exactly three shapes: `cat-file --batch-check` for BigInt size preflight, `version --build-options` for executable/ABI validation, and the §4 `diff-pairs` sequence for stdin-fed patch retrieval. The executable is canonicalized once (`realpath`) and the same stored absolute path is used for the probe and all spawns.

No shell, no string-built commands; refs and pathspecs are validated then passed as argv after `--`. SHA-256 repositories are explicitly rejected with `E_GIT_UNSUPPORTED`. Stage 3 additionally enforces the ADR-030 §2 platform floors (Windows Git ≥2.55.0, `sizeof-size_t==8`, `sizeof-long∈{4,8}`; Linux Git ≥2.50.0, both ==8; other platforms unsupported in Stage 3 v1); ABI/version failures are `E_GIT_UNSUPPORTED`.

### 7.2 Identity and hashing

All hashes use domain-separated, length-prefixed encoding (ADR-025). Exact inputs:

- `treeDigest = sha256("changeimpact.tree.v1" || sortedEntries)`. Entries sort by raw path bytes; each contributes raw path bytes, `rawDigest`, `mode`, `objectRef` (`blobOid` for committed trees, `contentHash` for worktree files), and `size`. File text, timestamps, author/committer identity, and absolute paths are excluded.
- `snapshotId = sha256("changeimpact.snapshot.v1" || kind || commitSha-or-empty || dirtyFlag || includeUntrackedFlag || treeDigest)`. Identical for the same commit in any clone; repository identity is recorded separately on the snapshot. Excluded: repository identity, analyzer/git-intel versions, Git version, all config hashes, timestamps, absolute paths.
- `analysisId = sha256("changeimpact.analysis.v2" || baseSnapshotId || headSnapshotId || gitConfigHash || effectiveLimitsHash || analyzerVersion || gitIntelVersion || gitVersion || reportSchemaVersion)`.
  - `gitConfigHash`: `comparison`, `renameThreshold`, `copyThreshold`, `detectCopies`, and path-filter/exclude settings affecting the analyzed file set.
  - `effectiveLimitsHash`: only limits that can change a successful report or its gaps — `maxFileBytes`, `maxBlobBytes`, `maxGaps`, `maxSymbolMatchesPerHunk`, `maxRenameCandidates`. These are recorded in report metadata.
  - Hard-failure limits (`maxFiles`, `maxDirectories`, `maxEntries`, `maxTotalBytes`, `maxDepth`, `maxOutputBytes`, `maxPatchBytes`, `maxChangedFiles`, `maxHunks`, `maxHunkLines`, `commandTimeoutMs`, path length) and timeouts are excluded from `analysisId`. Exceeding any of them produces a typed incomplete/failure result (`E_LIMIT_EXCEEDED` / `E_GIT_TIMEOUT`), never a complete report.
  - Git version is **included** as normalized `git version` output because it can affect diff/rename behavior. It is recorded in report metadata. Full-report byte identity therefore requires the same Git version; CI must pin a behavioral version for golden tests, or golden assertions must compare a version-independent `changeDigest` while asserting recorded `gitVersion`. Run IDs, AI state, and absolute paths remain excluded.

Reports contain both snapshot IDs and `analysisId`; snapshots are immutable.

### 7.3 Comparison and WORKING_TREE

Default comparison is three-dot merge-base; `comparison: "direct"` selects two-dot tree comparison. Missing base/merge-base fails explicitly.

`WORKING_TREE` head semantics (ADR-025):
- HEAD OID is context only; content is the worktree snapshot from `repo-intel`.
- Status comes from `git status --porcelain=v1 -z`.
- Staged (`M `, `A `, `R `, `C `) and unstaged (` M`, ` D`, `MM`) changes use final worktree content. Staged/worktree deletions are deleted files; `AD` emits `staged-add-deleted-in-worktree`.
- `??` untracked files are excluded by default with `untracked-files-skipped`; included as added when `includeUntracked=true`.
- Unmerged statuses fail `E_GIT_UNMERGED`.
- Captured worktree bytes are authoritative for scanning and hunk-to-symbol mapping. Immutable capture means those bytes are fixed in the snapshot artifact, **not** that the filesystem is atomically frozen.
- Mutation detection: hash captured files, run status/diff with pathspecs from that capture, re-hash, and compare. If paths or hashes changed, discard and retry once with a fresh capture; if still changed, fail `E_GIT_WORKTREE_CHANGED`. This is before/after detection, not an atomic guarantee. A local process mutating files during the initial capture remains a residual limitation; committed snapshots are immune because Git objects are immutable.

### 7.4 Diff parsing

Authoritative file identity comes from `git diff --raw -z` status records (A/D/M/R/C/T/U/X; `M` may carry a dissimilarity score). Stage 2 implements two pure parsers (`parseRawDiff`, `parsePorcelainStatus`) that work on bytes and return deterministically sorted records using `Buffer.compare`. Raw diff is the sole rename/copy authority; porcelain status runs with `--no-renames` and is used for index/worktree/untracked/unmerged observation. All three Stage 2 commands pin `--ignore-submodules=none`. `readRawDiffCommit()` is a direct two-tree comparison on the effective base OID; `readRawDiffWorktree()` compares the pinned HEAD OID to the worktree; `readPorcelainStatus()` is an independent observation with no OID parameter. The combined worktree probe is explicitly non-atomic and leaves Stage 5 consistency retries untouched. Stage 3 retrieves commit-to-commit patches over the Stage 2 records themselves (ADR-030): when explicitly requested, the parser also retains each record's exact byte span (§8 tiling/re-parse validation before any spawn), fed records are streamed to `diff-pairs` on stdin in ≤64 KiB chunks (§7), and every fed record must map bijectively to exactly one output section (§21; the splitter recognizes only exact unprefixed `diff --git ` lines, never hunk-body content). Section identity is content-validated by the §14/§15 header serializers, the §18 R/C single-token decoder, and the §§16–19 grammar/tail rules; any mismatch is `E_GIT` with no partial changeset (§28). Hunks are parsed byte-wise with `BigInt` coordinates (§24). Stage 3 is commit-to-commit only: working-tree patch capture (including any scratch-file comparison) is Stage 5 (ADR-030 §29). Combined stdout+stderr is bounded by `min(maxPatchBytes, maxOutputBytes)`. Hunk ranges are half-open `[start, start + lines)`. CRLF and `\ No newline at end of file` are handled explicitly.

Paths use ADR-027 `RawPath`: `rawBase64` authoritative, `display` an injective POSIX string for Phase 1 `ScanManifest.path`, `rawDigest` for Phase 2 IDs. Invalid UTF-8 bytes are escaped as `\xNN`; literal backslashes as `\\`; control characters as `\n`/`\r`/`\t`/`\u00XX`. Display collisions fail rather than merge.

### 7.4.1 Path representations and filtering

Status: approved for future virtual scanning; not implemented in Stage 0/1.

Three representations remain distinct:

- **Raw identity.** `rawBase64`/`rawDigest` are authoritative for record identity, equality, capture and rehash keys, path-set comparison, duplicate detection, and consistency. Filtering and display strings never replace raw identity.
- **Filtering input.** Exclusion matching derives a decoded string from raw bytes: `decoded = rawBytes.toString("utf8")` (a leading U+FEFF is preserved), and validity is `Buffer.from(decoded, "utf8").equals(rawBytes)`. Valid UTF-8 uses `decoded`; invalid UTF-8 uses Node-compatible replacement decoding. `config.exclude` keeps Phase 1 semantics (`dot: true`, probes `p` and `p + "/"`); directory exclusions are component-based. Filtering is **not injective**: an invalid byte and a valid U+FFFD can decode to the same string, so filtering strings never merge records or influence identity. For valid UTF-8 POSIX paths this reproduces Phase 1 matcher input; for invalid UTF-8 only matcher-input compatibility is claimed, not filesystem capture parity.
- **Display.** ADR-027 escaped output is for manifests, reports, diagnostics, and serialization only. It is not the filtering input.

`.changeimpactignore` virtual-scanning semantics are **not** defined by this section; they remain a verification item before Stage 6.

### 7.5 Changed-symbol mapping

Phase 1 `SymbolNode` existing fields are `id`, `fileId`, `path`, `name`, `qualifiedName`, `kind`, `exported`, `defaultExport`, line/column/offset starts and ends, `signatureHash`, and `bodyHash`. It has no signature span, export span, body span, ordinal, or cross-revision identity. Phase 2 derives `ordinal`, `logicalSymbolKey`, optional ranges, and `rawPathDigest` in the engine; Phase 1 artifacts are never mutated.

The Git R/C record is a **file-level** association only: it supplies the old/new path pair. Symbol identity is decided by the matching rules below and is never taken from Git's association.

- Two separate procedures:
  - **Same path:** group by `(rawPathDigest, qualifiedName, kind)`. Unique candidate on each side with at least one equal hash (`signatureHash` or `bodyHash`) → `confirmed`. Unique candidate with **both hashes differing** → capped at `probable`, `confidenceBasis: "same-name-kind-only"`, and `unstable-symbol-match` gap; ordinal cannot upgrade it. Multiple candidates → pair by equal `signatureHash`, then equal `bodyHash`, then `ordinal` only as a hint; ordinal-only or hash-less ties → `ambiguous-symbol-match` and `inferred`.
  - **Renamed file:** use the Git R association to pair old and new paths; path-digest equality is not required. Group by `(qualifiedName, kind)` within the rename pair and use the same pairing order; cap at `probable`, and at `inferred` with `unstable-symbol-match` if both hashes differ. Ambiguity emits `rename-ambiguous`.
- `ordinal` is a deterministic disambiguation hint from `startOffset` order, not an identity guarantee. Inserting an overload can shift ordinals. When both hashes change, ordinal alone cannot establish a confirmed logical-symbol match; the result is capped, explicitly gapped, or falls back to delete+add.
- Each hunk is split into old-side deleted lines and new-side added lines. Deleted lines map to base symbols; added lines map to head symbols; the matched sets are then compared.
- Classification: export flag differs → `export-changed`; `signatureHash` differs → `signature-changed`; `bodyHash` differs → `body-changed`; normalized hashes equal but raw text differs → `comment-only`; base only → `symbol-deleted`; head only → `symbol-added`; no symbols → `file-level` plus `unmapped-line-range` gap.
- Innermost overlapping symbol wins with deterministic tie-breaks; other overlaps are capped in `alsoMatched`.
- Same path + same blob OID + different mode → `mode-only-change` with no symbol changes. Different OID is a content change with a `modeChanged` flag.
- The report exposes only `certainty` and `confidenceBasis`. Numeric weights (`confirmed=0.95`, `probable=0.75`, `inferred=0.50`, `unknown=0.0`) are **internal engine ordering values only**, not serialized, not calibrated probabilities, and not usable for risk multiplication. No runtime claim is made.

### 7.6 Resource limits and gaps

Defaults and hard maxima are defined in ADR-029, plus the Stage 3 additions in ADR-030 §12 (timeout 30 s/300 s, output 64/256 MiB, patch 32/128 MiB, changed files 5k/50k, hunks 50k/500k, hunk lines 100k/1M, symbol matches 16/256, rename candidates 8/64, blob 2 MiB/1 GiB, aggregate blob 512 MiB/4 GiB). Effective content-affecting limits (`maxFileBytes`, `maxBlobBytes`, `maxGaps`, `maxSymbolMatchesPerHunk`, `maxRenameCandidates`) are hashed into `analysisId` and recorded in report metadata. Hard-limit exhaustion always produces a typed incomplete/failure result (`E_LIMIT_EXCEEDED` / `E_GIT_TIMEOUT`), never a complete report. Stage 3 size handling (ADR-030 §§11–12, 28): a present side larger than `maxBlobBytes` becomes a synthesized `file-too-large` gap and is never fed to Git; `maxTotalBlobBytes` is a hard-failure-only aggregate budget (512 MiB default / 4 GiB hard maximum, `BigInt` sum over final fed pairs, absent sides zero) whose breach returns `E_LIMIT_EXCEEDED` before patch generation and is excluded from `effectiveLimitsHash`/`analysisId`. `maxPatchBytes` bounds combined stdout+stderr via `min(maxPatchBytes, maxOutputBytes)`. `maxRenameCandidates` remains hashed but is unused in Milestone 2.3. Unsupported or weak-evidence cases become explicit gaps. Unsupported paths reuse the existing `scan-error` gap with precise structured detail; no new error or gap code is introduced for that case. The analyzer wall-clock timeout remains an accepted limitation.

## 8. Impact traversal

**Implementation status (M3-1/M3-2):** implemented in `@changeimpact/engine` (`traverseImpact`/`computeImpact`) and exposed on every `runChangeAnalysis` result as `impact` (findings, evidence, gaps, stats). Seeds are changed head symbols plus changed head files (mode-only excluded); package entry points for `public-surface` come from head-manifest `package.json` fields (`collectEntryPointPaths`). M3-3 adds the strict `impact-report@1.0` schema + builder/serializer (`@changeimpact/report`: findings + evidence + merged change/mapping/traversal gaps, `partial` flag, counts; no risk/test/AI fields) and the thin `analyze` CLI (same revision resolution as `changes`). M3-4 closes Phase 3: Fixture Repo D golden (barrels/aliases/cycles/dynamic import/public entry; dynamic findings probable, never confirmed), traversal property tests (mirror/oracle/termination), report path-escape rejection in the builder, and tracked benchmarks (`docs/PERFORMANCE.md`). Blob contents for virtual scans are fetched via verified `cat-file --batch` streaming (`GitRepository.readBlobContents`) — the earlier per-blob spawn loop cost ~157 ms/blob on Windows.

**Phase 4 report status (P4-4):** `impact-report` emits schema **1.1** (discriminated-union parser still accepts 1.0): additive required sections `testInventory`, `recommendations`, `testGaps`, `coverage`, `riskAssessments` plus scan counts/mode/coverage status. The Markdown renderer (`renderMarkdownReport`) composes change + impact reports into the ten required sections with deterministic escaping of all repository-controlled strings. CLI `analyze` gains `--format md`, `--coverage <file>`, and `--fail-on low|medium|high|critical` (exit 1 **after** output is written when any assessed finding meets the threshold; usage=2, analysis=3 preserved). One M2-6 follow-up landed with this milestone: virtual manifests are re-anchored at the repository root before analysis so TypeScript `paths` aliases resolve exactly as in filesystem scans (the synthetic `/` root broke alias candidate normalization).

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

(This rubric governs edge confidences. Test-mapping nominal confidences in §10.2 — e.g. Tier 2 at 0.70 with certainty `inferred` — are mapping weights, not edge confidences; ADR-031 R9.)

Finding confidence is the **minimum** edge confidence along the selected evidence path defined in §8.2 (bottleneck), never an average. This prevents a strong first hop from hiding a weak second hop. The confidence shown is the confidence of the retained path, not a claim about every possible path.

## 10. Test intelligence

### 10.1 Test discovery

A file is a test if any of:

- Path matches `**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}`
- Path is under `__tests__/`, `test/`, `tests/`
- It imports a known test framework (`vitest`, `@jest/globals`, `mocha`, `node:test`, `playwright/test`) and declares a test/suite call.

Framework detection informs reporting; execution is out of scope.

**Implementation status (P4-1):** test discovery (`detectTestFiles` in analyzer-ts: path conventions + framework import/declaration-call evidence, never bare identifiers) and engine mapping (`computeTestIntelligence`: Tier 1 symbol/file edges, Tier 2 conventions, Tier 4 bounded co-change via the git-intel history API) are implemented and exposed as `runChangeAnalysis().testIntelligence` (test files, ranked/deduped recommendations, test-gap rows). Tier 3 coverage arrives in P4-2; report surfacing in P4-4.

### 10.2 Test-to-code mapping

| Tier | Method | Confidence |
| --- | --- | --- |
| 1 | Test statically references the affected symbol (symbol edge), or imports the affected file (file edge) | Edge certainty; 0.95 confirmed / 0.85 probable nominal |
| 2 | Test path convention maps to source path | 0.7 nominal, certainty `inferred` |
| 3 | Coverage report (external input) maps line hits to symbols — runtime-observed observations only | n/a (no per-test attribution in Istanbul/V8) |
| 4 | Historical co-change between test and source | 0.4, certainty `inferred` |

> **ADR-031 adjustment:** Istanbul/V8 artifacts are aggregate (no per-test attribution), so Tier 3 in v1 produces runtime-observed symbol coverage observations and test-gap evidence — it never names an individual test. See ADR-031 decisions 2–4 and amendment R6/R9.

Recommendation rank: tier, then graph distance, then test path. Emit `test-gap` rows for assessed findings whose testGap factor is > 0 (weak or no mapping; ADR-031 R10/R11).

### 10.3 Coverage input (Phase 4)

Accept a coverage JSON artifact (Istanbul/V8 format) as an optional input; never execute tests. Validate schema, cap size, map covered lines to symbols, and label the source as runtime-observed.

**Implementation status (P4-2):** implemented in the engine (`parseCoverage`): explicit `istanbul`/`v8` adapters (structure-detected or explicit; unknown → `E_COVERAGE_UNSUPPORTED`, malformed → `E_COVERAGE_INVALID`), 64 MiB default artifact cap (256 MiB hard max), entry/record hard caps, safe path normalization against the snapshot root (escapes gapped+skipped, only relative paths serialized), Istanbul `sourceHash` staleness (sha1/sha256 of head content), per-adapter symbol fractions (Istanbul statements-in-span; V8 covered-byte union), and `runtime-observed` provenance. Aggregate artifacts never name a test; missing input is `not-provided`, never zero coverage. Results expose `runChangeAnalysis().coverage` and feed test-gap `coverageState`; the artifact digest is hashed into `analysisId` (v3 Phase 4 digest).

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

If `historicalChurn` is unavailable **or history is shallow** (ADR-031 R11: churn omitted, Tier 4 still uses the available window), its weight is redistributed proportionally to the other factors and the report states `model: reduced`.

Change severity:

| Change | Severity |
| --- | --- |
| Delete exported symbol | 1.0 |
| Signature change on exported symbol | 0.9 |
| Remove export | 0.85 |
| Signature change internal | 0.6 |
| Body change exported | 0.5 |
| Body change internal | 0.3 |
| Symbol-added exported | 0.25 |
| Export added (export-changed to public) | 0.5 |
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

**P4-0 resolution (ADR-031):** all ten questions are decided for `risk-model/0.1` — fixed caps (fan-in 50, reach 500, churn 20), independent public-surface factor, strong/weak/none test-gap semantics, package-entry public surface, bounded 200-commit history window with shallow/reduced behavior, proportional reduced-model redistribution, fixed 25-point bands, and round-once scoring with 4-decimal contributions (tolerance ≤1). Fixture E (P4-5) validates discrimination/monotonicity; changes require a successor ADR.

**Implementation status (P4-3):** implemented in the engine (`computeRiskAssessments`, exposed as `runChangeAnalysis().riskAssessments`): seed-anchored severity matrix (incl. defaultExport direction), target-anchored fan-in/reach (shared node-visit budget, memoized per target), testGap from Tier 1/2/4 mappings + stale-excluded coverage fractions, package-entry public surface, bounded-window churn (omitted → reduced on shallow/unavailable), proportional renormalization, round-once scoring. Assessments exist only for scored, non-test-only, non-unknown findings; impact confidence is never multiplied in.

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
| `history-unavailable` | bounded Git history could not be read; Tier 4/churn unavailable (Phase 4) |
| `history-shallow` | repository history is shallow; window truncated at the boundary (Phase 4) |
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
- AI text is stored outside the deterministic report hash as a separate `ai-explanation@1.0` artifact whose `status` (`ai-generated` vs `deterministic-fallback`) distinguishes model prose from the deterministic fallback (ADR-032).

## 14. Error handling

Typed errors with codes:

- `E_REPO_INVALID`, `E_REPO_NOT_GIT`, `E_PATH_ESCAPE`, `E_BASE_NOT_FOUND`
- `E_PROJECT_LOAD`, `E_PARSE`, `E_LIMIT_EXCEEDED`, `E_GIT`, `E_CANCELLED`
- `E_SCHEMA`, and the Phase 5 AI codes (`E_AI_DISABLED`, `E_AI_CONSENT_REQUIRED`, `E_AI_PROVIDER_CONFIG`, `E_AI_PROVIDER_UNSUPPORTED`, `E_AI_ENDPOINT_REJECTED`, `E_AI_NETWORK`, `E_AI_TIMEOUT`, `E_AI_ABORTED`, `E_AI_RESPONSE_INVALID`, `E_AI_RESPONSE_TOO_LARGE`, `E_AI_PAYLOAD_LIMIT`, `E_AI_PAYLOAD_INVALID`, `E_AI_CITATION_INVALID`, `E_AI_POLICY_UNVERIFIED` — ADR-032 item 9)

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
