# Architecture Decision Records

Format: lightweight ADR. Status values: `proposed`, `accepted`, `superseded`, `rejected`.

---

## ADR-001 — Monorepo with pnpm workspaces and Turborepo

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The product needs a reusable analysis engine plus CLI, API, web, worker, and GitHub integration. These surfaces must share domain types without drifting.  
**Decision:** A single pnpm workspace with `apps/*`, `packages/*`, `integrations/*`, orchestrated by Turborepo for `build`, `lint`, `typecheck`, `test`, and `test:integration`. Internal packages use `workspace:*` and are imported by package name, never by relative path across packages.  
**Consequences:**
- One lockfile and one version of shared dependencies.
- Turborepo caching speeds CI; task graph is explicit.
- Boundary violations are lint-enforced.
- Slightly more setup than a single package.
**Alternatives:** separate repos (rejected: version skew, duplicated types); Nx (rejected: heavier, and Nx is a competitor we should not couple to); npm workspaces (viable, but pnpm's strictness is preferred).

---

## ADR-002 — Pin TypeScript 6.0.x for analysis; wait for TS 7.1 API

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** TypeScript 7.0 (2026-07-08) is the native Go compiler with 8–12× faster builds, but it ships **without a programmatic API**. Microsoft states a new API is targeted for 7.1 and recommends running TS 6.0 side-by-side via `@typescript/typescript6` for tools that embed the compiler. Our engine depends on `ts.createProgram`, `TypeChecker`, symbol resolution, and module resolution. `ts-morph` 28 is built against TS ~6.0.2.  
**Decision:** Pin `typescript@6.0.3` for `analyzer-ts`; any later `ts-morph` adoption must use the same compiler line. Do not import TS 7.0 internals. Track TS 7.1; implement a new analyzer adapter behind the `Analyzer` interface only after fixture parity tests pass.  
**Consequences:**
- Slower parsing than native TS, acceptable at the initial scale.
- The repo builds with TS 6; migration is deliberate, not automatic.
- We avoid depending on unstable/private APIs.
**Alternatives:** TS 7 (rejected: no API); tree-sitter only (rejected: no type/symbol resolution); TypeScript 5.x (rejected: older semantics, no benefit).

---

## ADR-003 — ts-morph for ergonomics, raw compiler API for hot paths

**Status:** accepted; narrowed by ADR-021 for Phase 1  
**Date:** 2026-12-02  
**Context:** `ts-morph` dramatically reduces compiler-API boilerplate for symbol navigation, but wraps many nodes and can be memory-heavy on large programs. Raw `TypeChecker` access is faster and more explicit.  
**Decision:** Use `ts-morph` for symbol/project traversal and declaration handling in Phase 1. Use raw TypeScript compiler APIs for performance-critical extraction (imports, reference walking, resolution) where profiling shows overhead. Both must be behind `analyzer-ts` internal interfaces so callers never depend on either.  
**Consequences:**
- Faster iteration initially; optimization stays local.
- Two API styles require discipline and shared normalization helpers.
- Benchmarks decide where raw API is justified.
**Alternatives:** ts-morph only (rejected: performance risk); raw API only (rejected: slower to build correctly); dependency-cruiser/madge (rejected: insufficient symbol semantics).

---

## ADR-004 — Custom deterministic graph instead of graphology

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The engine needs reverse adjacency, deterministic BFS/DFS, stable ordering, and serialization. `graphology` is capable but adds a dependency and its own ID/attribute conventions.  
**Decision:** Implement a minimal graph in `@changeimpact/core`: `Map<NodeId, Node>` plus forward/reverse `Map<NodeId, Edge[]>`, sorted on insertion or serialization. Add algorithms only as needed (BFS, shortest path, SCC later). Revisit graphology if advanced algorithms (centrality, community detection) become requirements.  
**Consequences:**
- Full control over determinism and memory layout.
- Small maintenance burden (well-tested core algorithm).
- No graph library lock-in.
**Alternatives:** graphology (deferred); ngraph (deferred); SQL recursive CTE (rejected for local mode and portability).

---

## ADR-005 — simple-git with a hardened Git CLI, not isomorphic-git

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** We need snapshot metadata, diffs, renames, and file content at revisions. isomorphic-git is pure JS and portable but slower and may diverge from Git behavior on edge cases. The Git CLI is ubiquitous and fast, but repository-controlled config can execute programs (`diff.external`, `textconv`, hooks).  
**Decision:** Use `simple-git` 4.x as a typed wrapper, but route every invocation through one hardened runner that disables hooks, external diff, textconv, pager, and optional locks; uses a sanitized environment; allowlists subcommands; and applies timeouts/output caps. Never run state-changing Git commands.  
**Implementation note (Milestone 2.2):** the hardened runner is implemented with `child_process.spawn` and `shell: false`; `simple-git` is not a dependency. This is permitted by the alternatives below.\
**Consequences:**
- Fast, faithful Git semantics.
- Security depends on the runner being the only path to Git (lint/test enforced).
- The runner carries a dedicated test matrix: unusual refs/filenames, malicious `.git/config`, Windows junctions/reparse points, path escape, and command timeouts (ADR-019, SECURITY §14).
- Windows/macOS/Linux require Git installed (documented prerequisite).
**Alternatives:** isomorphic-git (rejected: performance/edge cases); direct `child_process` (kept internally, but wrapped); `nodegit` (rejected: native build fragility).

---

## ADR-006 — Local-first engine; Postgres/Redis only in server mode

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The MVP must run on a developer machine with no infrastructure. The proposed stack included PostgreSQL and Redis/BullMQ from the start.  
**Decision:** `@changeimpact/engine` has no database, queue, or network dependency. CLI runs stages in-process and writes JSON/Markdown. PostgreSQL and BullMQ are introduced in Phases 6/8 for server mode, behind repository/queue interfaces.  
**Consequences:**
- Zero-infrastructure adoption and easier security review.
- Server features must not leak into the engine's public API.
- Two persistence paths to test (artifact files vs database).
**Alternatives:** server-first (rejected: adoption friction); SQLite for CLI (deferred as an optional cache/index); embedded queue (unnecessary now).

---

## ADR-007 — AI is an optional, consent-gated explainer; it cannot change findings

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** AI can make impact reports more readable, but LLM-inferred dependencies would violate the product's evidence principle and create privacy risk.  
**Decision:** The deterministic engine produces the report. AI runs only after explicit consent, receives only an allowlisted/redacted evidence payload, has no tools, and returns a schema-validated explanation that cites existing evidence IDs. AI output is stored separately and excluded from report hashes. AI failure never blocks deterministic analysis.  
**Consequences:**
- Trust and privacy are preserved.
- Explanations may be less "smart" than a full-repo agent, by design.
- Additional consent/redaction test surface.
**Alternatives:** AI-assisted graph building (rejected: unverifiable); full-repo prompts (rejected: privacy/IP risk); no AI (viable fallback, but explanations have user value).

---

## ADR-008 — Evidence IDs, certainty taxonomy, and min-confidence paths

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** "Affected" is meaningless without provenance. Static imports also do not prove runtime execution, and users need to distinguish hard facts from guesses.  
**Decision:** Every edge/finding cites immutable evidence. Certainty is `confirmed | probable | inferred | unknown`. Finding confidence is the minimum edge confidence on the selected primary evidence path. Unknown relationships are reported as gaps and never scored. Reports use "may be affected", not "will break". Path selection is specified in ADR-016.  
**Consequences:**
- Auditable, explainable reports.
- More storage and schema complexity.
- Some real relationships will be under-claimed; acceptable.
**Alternatives:** single confidence score without taxonomy (rejected: hides uncertainty); probabilistic model (premature).

---

## ADR-009 — Versioned JSON report as the primary contract

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** CLI, API, web, GitHub comments, and CI all need the same data. Rendering directly from internal objects would couple surfaces to engine internals.  
**Decision:** Define `impact-report@1.0` as a versioned JSON schema validated by Zod. Markdown/HTML/PR comments are pure renderers over that model. Breaking changes require a new schema version and migration notes. Deterministic serialization is a tested guarantee.  
**Consequences:**
- Stable integration surface and easy golden tests.
- Schema evolution discipline.
- Slight duplication between domain types and report DTOs (intentional boundary).
**Alternatives:** render from domain objects (rejected: brittle); protobuf (rejected: ecosystem friction); HTML-first (rejected: not machine-consumable).

---

## ADR-010 — Fastify API + Next.js web as separate apps

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The API serves CLI, GitHub, and web. Next.js API routes would couple the engine to the web deployment and complicate self-hosting.  
**Decision:** `apps/api` is a standalone Fastify 5 service; `apps/web` is a Next.js 16 App Router client. Shared request/response schemas live in `@changeimpact/core` (Zod) or a dedicated contract module.  
**Consequences:**
- Independent scaling/deployment; API usable without the UI.
- CORS/auth must be explicit.
- Two dev servers locally (Turborepo runs both).
**Alternatives:** Next.js full-stack (rejected: coupling); tRPC (rejected: non-JS consumers); GraphQL (rejected: unnecessary).

---

## ADR-011 — Deterministic risk model with visible weights

**Status:** accepted, implementation deferred to Phase 4; weights provisional  
**Date:** 2026-12-02  
**Context:** Risk scores are easy to fake and hard to trust. AI-generated scores are unacceptable.  
**Decision:** A fixed, versioned formula with six factors and documented, **provisional** weights. Every assessment stores raw values, normalized values, weights, contributions, and evidence IDs. One `RiskAssessment` is computed per `ImpactFinding`; there is no repository/change-set-level score in v1 (summary aggregates are counts only). Missing optional factors trigger a documented reduced model. Weights and thresholds are calibrated on fixtures before release and changes require an ADR. Risk scoring is not implemented in Phase 1.  
**Consequences:**
- Explainable and reproducible.
- Scores are relative, not probabilities; documentation must say so.
- Calibration and normalization questions remain open (ANALYSIS_ENGINE §11.4).
- Early reports may use `risk-model/0.x` and must label scores provisional.
**Alternatives:** ML risk model (rejected for v1: unexplainable, data-hungry); severity-only (rejected: ignores reach/tests).

---

## ADR-012 — No repository code execution, ever

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** Running tests, builds, package managers, or Git hooks during analysis would provide runtime signal but creates arbitrary-code-execution risk and non-determinism.  
**Decision:** Static analysis only. Coverage/test results may be supplied as pre-generated artifacts. No `npm install`, no test runner, no `tsc` child process, no hooks, no custom compiler plugins.  
**Consequences:**
- Safe analysis of untrusted repositories.
- No runtime proof; documented limitation.
- Users must run tests themselves if they want coverage input.
**Alternatives:** sandboxed execution (rejected for MVP: heavy, platform-specific); opt-in execution (deferred, would require strong sandboxing).

---

## ADR-013 — License: decision deferred

**Status:** proposed  
**Date:** 2026-12-02  
**Context:** An open-source developer product needs a clear license, but the open-core boundary (hosted dashboard? GitHub App?) affects the choice.  
**Options:** Apache-2.0 (patent grant, enterprise-friendly), MIT (maximal adoption), AGPL-3.0 (protects hosted competitors, scares some enterprises), source-available (complicates "open-source" positioning).  
**Recommendation:** Apache-2.0 for the core/CLI, with a separate commercial license only if a hosted service is added. Final decision requires founder input before Phase 1 code is published.  
**Consequences:** Until decided, no LICENSE file and no external contributions.

---

## ADR-014 — Framework-specific analysis is deferred and explicit

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** Next.js route conventions, NestJS DI, decorators, and bundler aliases create dependencies that a pure TS graph will miss. Claiming support without adapters would violate the "no fabricated findings" principle.  
**Decision:** MVP analyzes standard ES modules/CommonJS and TypeScript resolution only. Unsupported framework behavior is listed as a gap with a code (`unsupported-framework-pattern`) when detected. Adapters (Next.js routes, NestJS providers) are separate milestones after Phase 4, each with fixtures and explicit confidence rules.  
**Consequences:**
- Honest coverage; fewer false claims.
- Some real impact is missed in framework-heavy repos (documented).
- Adapter interface must be designed before Phase 5.
**Alternatives:** heuristic framework detection in v1 (rejected: unverifiable); ignore the issue (rejected: trust risk).

---

## ADR-015 — Workspace and testing conventions

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** Consistent conventions reduce review friction and prevent cross-package coupling.  
**Decision:**
- Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- Public APIs export explicit types; no `any`.
- Zod at every external boundary (config, CLI input, API, report).
- Vitest projects per package; shared fixture builders in `@changeimpact/testing`.
- Errors are typed codes, not string matching.
- Structured logs only (`pino`), no `console.log` in packages.
- Conventional Commits; PRs include tests and docs.
**Consequences:** Slight upfront friction; long-term maintainability.
**Alternatives:** looser defaults (rejected: drift).

---

## ADR-016 — Deterministic primary evidence-path selection

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** A node can be reachable from a change through many paths of different quality. Reporting an arbitrary or order-dependent path would make findings irreproducible and could hide weak hops. Retaining every path would explode report size on highly connected graphs.  
**Decision:** Select exactly one primary path per finding using this order: (1) shortest path by edge count; (2) among equal-length paths, highest minimum edge confidence (bottleneck); (3) among equal bottlenecks, lexicographically smallest ordered edge-ID sequence; (4) seeds are depth 0 with confidence 1.0 and are never replaced. Traversal is level-by-level BFS so equal-depth improvements are resolved before a level closes. Alternative paths are **not retained or persisted in v1**; the report states the finding without implying path exclusivity. A future capped `alternatePaths`/`pathCount` field may be added if research shows a need.  
**Consequences:**
- Findings and report bytes are reproducible.
- The selected path is the strongest shortest-path explanation, not proof of the only route.
- Multi-path evidence is unavailable in v1; documented as a limitation.
- Path selection lives in `@changeimpact/core` as a pure algorithm.
**Alternatives:** first-discovered BFS path (rejected: confidence-blind); all shortest paths (rejected: unbounded); highest-confidence path regardless of length (rejected: prefers long, low-signal chains over direct ones).

---

## ADR-017 — Separate repository scanning from TypeScript analysis

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** Phase 0 documents inconsistently placed repository scanning inside `core` while also assigning file discovery to `analyzer-ts`. `core` must remain free of filesystem/process access, and TypeScript parsing must not own ignore rules, path safety, or scan caps.  
**Decision:** Introduce `@changeimpact/repo-intel` as the adapter that owns safe discovery: canonical root containment, symlink/junction policy, ignore rules, file/size/total caps, language classification, test-file classification, binary detection, and the deterministic scan manifest with scan gaps. `@changeimpact/analyzer-ts` consumes that manifest and owns tsconfig/project loading, AST/symbol extraction, module resolution, and graph construction. `@changeimpact/core` owns only types and pure algorithms.  
**Consequences:**
- Clear responsibility boundary and independent tests.
- `analyzer-ts` cannot silently re-enumerate the filesystem or bypass caps.
- One additional workspace package, no new runtime infrastructure.
- Package diagrams and responsibility tables must list `repo-intel` explicitly.
**Alternatives:** scanning inside `core` (rejected: violates purity); scanning inside `analyzer-ts` (rejected: mixes I/O policy with language parsing); one monolithic scanner package (rejected: hides the boundary).

---

## ADR-018 — Phase 1 is repository intelligence only

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The full engine includes Git, impact, tests, risk, AI, and server surfaces. Building them together would create untestable coupling and delay the first trustworthy milestone.  
**Decision:** Phase 1 implements only safe file discovery, JS/TS project loading, import/export and symbol extraction, dependency graph construction, deterministic JSON output, and golden/security tests. Git diff, impact traversal, test recommendations, risk scoring, AI, database, API, Redis/BullMQ, and dashboard are explicitly out of scope. The Phase 1 report schema must reject risk/impact/diff/test-recommendation fields. Test files may be classified as metadata only.  
**Consequences:**
- A small, verifiable foundation with a strong determinism contract.
- No user-facing blast-radius report until Phase 3.
- Later phases must not leak requirements backward into Phase 1.
**Alternatives:** deliver a thin end-to-end impact slice first (rejected: Git and evidence complexity would dominate); build the UI first (rejected: fake screens).

---

## ADR-019 — Expanded Git and filesystem security test matrix

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** Git invokes repository-controlled configuration and handles hostile path/ref input. Phase 0 tests covered ext-diff and textconv but not the full boundary: unusual refs/filenames, hooks/pager, Windows junctions/reparse points, path escape, and timeouts.  
**Decision:** Before Phase 2 acceptance, the hardened Git runner and repo scanner must pass a test matrix covering:
- malicious `.git/config`: `diff.external`, `textconv`, hooks, pager, external diff drivers;
- unusual refs: leading `-`, control characters, missing/ambiguous refs, refs with whitespace;
- unusual filenames: spaces, newlines, Unicode, leading dashes, quotes, very long names;
- Windows junctions and reparse points that escape the root;
- path escape via `..`, absolute paths, device/UNC paths;
- command timeouts and output-cap enforcement with `E_GIT_TIMEOUT`/`E_LIMIT_EXCEEDED`.
Execution must not occur in Phase 1; the matrix is recorded now and enforced when Git intelligence starts.  
**Consequences:**
- A concrete security gate for Phase 2.
- Cross-platform CI fixtures for Windows-specific path types.
- Slightly longer Phase 2 test suite.
**Alternatives:** rely on generic unit tests (rejected: misses config-driven execution); test only on Linux (rejected: Windows is a primary target).

---

## ADR-020 — Phase 1 CLI is the composition root; engine package deferred

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The architecture assigns orchestration to `@changeimpact/engine`, but the Phase 1 implementation brief restricts the package set to `core`, `repo-intel`, `analyzer-ts`, `report`, and `cli`. Phase 1 has exactly one surface (the CLI) and one pipeline (scan → analyze → report); a separate engine package would be a thin pass-through with no second consumer.  
**Decision:** In Phase 1, `apps/cli` owns the composition function `runScan()` and calls `repo-intel` → `analyzer-ts` → `report` in order. No `@changeimpact/engine` package is created. The engine package is introduced in Phase 2 when Git intelligence adds a second pipeline stage and multiple consumers (CLI, future API/worker) need a surface-independent orchestrator. `runScan()` must remain free of CLI formatting and process concerns so it can be moved without behavior change.  
**Consequences:**
- No empty or pass-through package.
- One temporary composition location to migrate in Phase 2.
- CLI tests exercise the full Phase 1 pipeline.
- SYSTEM_ARCHITECTURE's engine box remains the target architecture; Phase 1 implements only its scan composition.
**Alternatives:** create `@changeimpact/engine` now (rejected: violates the Phase 1 package scope and adds no capability); put orchestration in `analyzer-ts` (rejected: violates ADR-017 boundaries); put it in `core` (rejected: core must stay pure).

---

## ADR-021 — Phase 1 uses the raw TypeScript Compiler API with an allowlist host

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** ADR-003 selects `ts-morph` for symbol/project traversal. Phase 1 requires a hard guarantee that the analyzer cannot read or parse files outside the `ScanManifest` (ADR-017, SECURITY §7). A normal ts-morph project uses a real filesystem host and can lazily load imports outside the manifest, bypassing scan caps. A custom ts-morph `FileSystemHost` is possible but adds a large surface to audit. The raw Compiler API supports a small, explicit `CompilerHost` that permits only manifest files plus TypeScript lib files.  
**Decision:** Phase 1's `analyzer-ts` uses the TypeScript 6.0.x Compiler API directly (`createProgram`, `TypeChecker`, `resolveModuleName`) with a manifest allowlist `CompilerHost`. `ts-morph` is not a Phase 1 runtime dependency and is not used. It remains a candidate for Phase 3+ refactoring ergonomics if it can consume the same allowlist host or if the host constraint is relaxed by a later ADR.  
**Implementation note (Milestone 2.3 Stage 1):** the manifest-backed host uses the TypeScript 6.0.3 runtime export `ts.matchFiles` for `readDirectory`. This is an internal, undocumented TypeScript API, not a public compatibility promise. The call is isolated behind a narrow adapter and must be re-verified, not merely detected, on every TypeScript upgrade. A missing or incompatible implementation fails explicitly and must never fall back to live filesystem enumeration.\
**Consequences:**
- File access is bounded by the scan manifest by construction; blocked reads become gaps, not silent extra parsing.
- More compiler-API boilerplate than ts-morph; contained in `analyzer-ts`.
- ADR-003 is narrowed, not revoked: ts-morph remains the preferred ergonomic layer where the allowlist can be preserved.
- Phase 1 tests must prove out-of-manifest imports do not create edges or symbols.
**Alternatives:** ts-morph with default host (rejected: can bypass caps); ts-morph with a full custom host (rejected: larger audit surface for Phase 1); tree-sitter (rejected: no symbol/type resolution).

---

## ADR-022 — Phase 1 uses one root tsconfig context; per-project references deferred

**Status:** accepted  
**Date:** 2026-12-02  
**Context:** The roadmap's target Phase 1 includes tsconfig/solution/project-reference loading. Grouping files by nearest tsconfig and creating one program per project would add multi-program symbol identity, cross-program resolution, and deterministic merge complexity before the first graph is validated. The Phase 1 fixtures only require a root tsconfig and `paths` aliases.  
**Decision:** Phase 1 reads the root `tsconfig.json` (if present) and applies its compiler options to every source file in the manifest in a single TypeScript program. Nested package tsconfigs and solution-style project references are not loaded separately. Missing root config falls back to explicit safe defaults. This is an explicit approximation, not a claim of full project-reference support.  
**Consequences:**
- Simpler, deterministic Phase 1 graph and one symbol identity space.
- Files with per-package compiler options may resolve differently than their package would.
- Per-project grouping and project references are a Phase 2/3 enhancement with fixture parity tests.
- README and analysis docs must state the limitation.
**Alternatives:** full multi-project grouping now (rejected: scope and determinism risk); ignore tsconfig entirely (rejected: path aliases and module resolution would be wrong).

---

## ADR-023 — Phase 2 package topology and engine transition

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** ADR-020 deliberately kept the CLI as the Phase 1 composition root and deferred `@changeimpact/engine` to Phase 2. Phase 2 adds Git snapshot resolution, virtual snapshots, base/head analysis, and change mapping; leaving that orchestration in the CLI would couple a second pipeline to a surface. Phase 1 `repo-intel` scans only the filesystem, but Git snapshots exist as in-memory blobs and must not be written to disk to be analyzed.\
**Decision:**
- Introduce `@changeimpact/git-intel` as the only adapter allowed to execute Git. It produces repository identity, snapshots, tree entries, blob contents, and raw changes. It does not parse TypeScript, classify files, or build reports.
- Extend `@changeimpact/repo-intel` with a `scanVirtualFiles` entry point that applies the existing scan policy (caps, language/test classification, ignore semantics where applicable, gaps) to in-memory `(path, content)` entries. Paths use the injective `RawPath.display` string from ADR-027. `scanRepository` delegates to it after safe filesystem reads. Git blobs never bypass scan policy and are never written to temporary files. Exclusion filtering is a separate projection: it uses the decoded raw path from ADR-027, never the display string. `.changeimpactignore` virtual-scanning semantics remain subject to verification before Stage 6.
- Introduce `@changeimpact/engine` in Phase 2, fulfilling ADR-020. It owns `runScan()` (moved unchanged from the CLI) and `runChangeAnalysis()` (git-intel → repo-intel virtual scan → analyzer-ts on base and head → changed-symbol mapping → report). Derived symbol fields (ADR-026) are computed here; Phase 1 `SymbolNode` and `AnalysisArtifacts` are not mutated.
- `@changeimpact/cli` becomes a thin surface: argument parsing, formatting, exit codes. No composition logic remains there.
- `@changeimpact/core` gains Git/snapshot/change contracts, Git config validation, error codes, and gap codes. `@changeimpact/report` gains the `change-report@1.0` schema. Test helpers remain in the existing root `test/` directory; no new `@changeimpact/testing` package is added in Phase 2. No API, DB, queue, web, GitHub App, AI, impact traversal, test recommendation, or risk package is added.
**Consequences:** one surface-independent orchestrator, two analyzer invocations per change report, one additional adapter package, and a behavior-preserving move of `runScan()`.
**Alternatives:** keep CLI composition (rejected: second pipeline would be surface-coupled); put Git logic in `analyzer-ts` (rejected: violates ADR-017); materialize Git snapshots to temp files and reuse `scanRepository` unchanged (rejected: extra I/O, symlink/path risk, and TOCTOU).

---

## ADR-024 — Hardened Git runner contract

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** SECURITY §4 and ADR-019 require that a repository never execute hooks, external diff drivers, textconv filters, or pagers. Git is invoked with untrusted refs, paths, and repository-controlled config. Shell interpolation would turn unusual filenames into command-injection vectors. Applying diff-only flags to unrelated subcommands is invalid and makes the runner untestable.\
**Decision:** one internal runner in `@changeimpact/git-intel` builds argv in three explicit layers:

1. **Global options (every invocation):**
   `-c core.hooksPath=`, `-c core.pager=`, `-c pager.diff=false`, `-c core.fsmonitor=false`, `--no-pager`, `--no-optional-locks`.
2. **Environment sanitization (separate from argv):**
   force `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`; unset `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG`, `GIT_CONFIG_COUNT`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_TRACE*`; sandbox `HOME` and `XDG_CONFIG_HOME`.
3. **Subcommand-specific options (only where valid):**

| Subcommand | Permitted options |
| --- | --- |
| `rev-parse` | `--verify`, `--end-of-options`, `--show-object-format` |
| `cat-file` | `-p` / explicit blob read; no diff flags |
| `ls-tree` | `-r -z --long <tree>` |
| `diff` | `--raw -z`, `--unified=0`, `--no-color`, `--no-ext-diff`, `--no-textconv`, `--find-renames=<n>%`, optional `--find-copies=<n>%` |
| `status` | `--porcelain=v1 -z --untracked-files=all\|no` |
| `merge-base` | `<ref> <ref>` only |
| `for-each-ref` | `--format=<safe>` |
| `version` | none |

Rules:
- invoke Git with an **argument array** only (`child_process.spawn` with `shell: false`, or an equivalent `execFile`-style API); never `exec`, shell strings, or template-built commands;
- allowlisted read-only subcommands only; never writing commands (`checkout`, `reset`, `clean`, `apply`, `fetch`, `pull`, `submodule update`, `config` writes);
- refs validated before argv and resolved with `--end-of-options`; leading `-`, control characters, whitespace, `..`, `@{`, `:`, `\`, and glob metacharacters are rejected unless they are explicit OIDs;
- pathspecs passed only after `--`, using validated raw path bytes;
- detect object format with `git rev-parse --show-object-format`; SHA-256 repositories are explicitly rejected with `E_GIT_UNSUPPORTED` in Phase 2; only SHA-1 (40-hex OIDs) is supported;
- timeouts, stdout/stderr byte caps, cancellation with process termination, and typed errors `E_GIT_TIMEOUT`, `E_GIT`, `E_LIMIT_EXCEEDED`, `E_GIT_UNSUPPORTED`;
- exact argv assertions in unit tests so no flag leaks into the wrong subcommand.

**Diff execution contract (Milestone 2.3, approved):**
- Raw diff and patch output are separate invocations; `-z` applies to the raw format only, and patch pathnames are never parsed for identity.
- Patch commands pass `--exit-code`. A dedicated diff runner accepts exit codes 0 and 1 only, and only when stderr is empty and the output is recognisable as diff output. A missing file also returns 1 with stderr, so exit code alone is insufficient; invalid exit-1 results become typed `E_GIT` errors.
- Patches are generated per file: commit pairs use the raw record's two validated blob OIDs; a working-tree new side is materialised into private scratch files and compared with `git diff --no-index` with external diff and text conversion disabled. No write is made to the repository object database.
- `maxPatchBytes` is an aggregate budget across the comparison, decremented from combined stdout plus stderr. Patches run sequentially so the budget accounting is exact.
- `-c diff.renameLimit=1000` pins inexact rename detection. Exact renames may still be detected above the limit; rename detection is never claimed to be unlimited or fully independent of Git's internals.
- No minimum Git version is declared yet. A supported floor requires oldest-version Linux and Windows CI evidence.

**Stage 2 implementation note (Milestone 2.3):** both raw diff variants use the exact shape `-c diff.renameLimit=1000 diff --raw -z --no-color --no-ext-diff --no-textconv --no-abbrev --ignore-submodules=none -M<renameThreshold>% [-C<copyThreshold>% iff detectCopies] <fullOid> [<fullOid>] --` and never `--exit-code` or `--find-copies-harder`. Porcelain status uses `status --porcelain=v1 -z --untracked-files=all|no --no-renames --ignore-submodules=none`; the legacy 4-argument status shape stays available for unchanged `readStatus()`. Merge-base retrieval uses `merge-base --all <oid> <oid>` through an internal `runWithAllowedExits(args, [0, 1])` path; `run()` itself is unchanged and still rejects every nonzero exit. The legacy single-base `merge-base <a> <b>` shape is no longer allowlisted; `resolveMergeBase()` delegates to `readMergeBases()` + `selectEffectiveBase()`. `assertGitExecutable()` uses process-tree termination, a bounded timeout, a 4 KiB output cap, and bounded settlement on both POSIX and Windows. All new argv shapes are exact allowlist entries and reject near-misses. `--ignore-submodules=none` overrides `submodule.<name>.ignore`, `.gitmodules` ignore settings and `diff.ignoreSubmodules`.

**Consequences:** the runner is a security boundary and sole Git access path; adversarial tests are mandatory; SHA-256 support would need a later ADR.
**Alternatives:** isomorphic-git (rejected in ADR-005); direct `child_process.exec` (rejected: shell injection); one undifferentiated flag list (rejected: invalid flags and untestable); allowing repository config (rejected: RCE).

---

## ADR-025 — Snapshot identity, analysis identity, comparison mode, and WORKING_TREE

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** ANALYSIS_ENGINE §7.2 sketched a naive concatenation including `analyzerVersion`. Mixing tooling versions into content identity makes caches unstable. Phase 2 also needs exact working-tree semantics and consistency between raw Git metadata and patch hunks when files change during analysis.\
**Decision:**

**Canonical hashing:** every hash input uses a domain-separated, length-prefixed encoding. No ambiguous string concatenation.

- `treeDigest = sha256("changeimpact.tree.v1" || sortedEntries)`. Entries sort by raw path bytes. Each entry contributes, in order: raw path bytes, `rawDigest`, `mode`, `objectRef` (`blobOid` for committed trees, `contentHash` for working-tree files), and `size`, each length-prefixed. File text, timestamps, author/committer identity, and absolute paths are excluded.
- `snapshotId = sha256("changeimpact.snapshot.v1" || kind || commitSha-or-empty || dirtyFlag || includeUntrackedFlag || treeDigest)`. It is content identity only and is therefore identical for the same commit in any clone. Excluded: repository identity (`repositoryId` is location-specific and is recorded separately), analyzer version, git-intel version, Git version, all config hashes, timestamps, absolute paths. `repositoryId` remains available on the `Snapshot` and in repository metadata for associating a snapshot with a checkout.
- `analysisId = sha256("changeimpact.analysis.v2" || baseSnapshotId || headSnapshotId || gitConfigHash || effectiveLimitsHash || analyzerVersion || gitIntelVersion || gitVersion || reportSchemaVersion)`.
  - `gitConfigHash` includes exactly `comparison`, `renameThreshold`, `copyThreshold`, `detectCopies`, and validated path-filter/exclude settings that change the analyzed file set.
  - `effectiveLimitsHash` includes only limits that can change a **successful** report's contents or gaps: `maxFileBytes`, `maxBlobBytes`, `maxGaps`, `maxSymbolMatchesPerHunk`, and `maxRenameCandidates`. These are also recorded in report metadata.
  - Hard-failure limits (`maxFiles`, `maxDirectories`, `maxEntries`, `maxTotalBytes`, `maxDepth`, `maxOutputBytes`, `maxPatchBytes`, `maxChangedFiles`, `maxHunks`, `maxHunkLines`, `commandTimeoutMs`, path length) are excluded from `analysisId`. If any is exceeded, the run fails or is marked incomplete with a typed error (`E_LIMIT_EXCEEDED` / `E_GIT_TIMEOUT`); it must never produce a report labeled complete.
  - **Git version is included** as the normalized `git version` output because it can affect diff and rename/copy behavior. It is recorded in report metadata and hashed into `analysisId`. Consequently, byte-identical **full** reports require the same Git version; CI must pin a behaviorally consistent Git version for golden tests, or golden assertions must compare a version-independent `changeDigest` while separately asserting the recorded `gitVersion`. Queue/run IDs, AI state, and absolute paths remain excluded.

**Comparison:** default is three-dot merge-base (`base...head`); `comparison: "direct"` uses two-dot tree comparison. Missing base or merge-base fails with `E_BASE_NOT_FOUND` / `E_GIT_MERGE_BASE_NOT_FOUND`, never a partial result.

**WORKING_TREE semantics:**
- `HEAD` OID is recorded for context, but content is the worktree bytes captured by `repo-intel` under existing path/symlink/cap policy. An immutable snapshot means those captured bytes are authoritative for scanning and hunk-to-symbol mapping; it does **not** mean the OS filesystem is atomically frozen.
- Status comes from `git status --porcelain=v1 -z --untracked-files=all|no`.
- Staged (`M `, `A `, `R `, `C `) and unstaged (` M`, ` D`, `MM`) changes are reported with captured worktree content as the head state; staged deletion or worktree deletion produces a deleted file; `AD` emits gap `staged-add-deleted-in-worktree`.
- `??` untracked files are excluded by default with gap `untracked-files-skipped`; included as added when `includeUntracked=true`.
- Unmerged statuses (`UU`, `AA`, `DD`, `AU`, `UA`, `DU`, `UD`) fail with `E_GIT_UNMERGED`.
- Mutation detection: hash captured worktree files, run status/diff using pathspecs from that capture, re-hash, and compare. If paths or hashes changed, discard and retry once with a fresh capture; if still changed, fail `E_GIT_WORKTREE_CHANGED`. This is before/after detection, not an atomic guarantee. A local process mutating files during the initial capture remains a residual limitation; committed snapshots are immune because Git objects are immutable.

**Stage 2 implementation note (Milestone 2.3):** Stage 2 pins one full `headOid` for the commit-to-working-tree raw diff and never passes symbolic `HEAD` afterwards. Porcelain status is a separate live observation of HEAD/index/worktree and takes no OID; it is never described as relative to the pinned head. `readWorkingTreeChangeProbe()` records `commitDiff: null`, `worktreeDiff: { kind: "worktree", baseOid: pinnedHeadOid, head: "worktree" }`, `statusObservation: "independent"` and `observation: "non-atomic"`. Stage 2 does not implement rehashing, retries or `E_GIT_WORKTREE_CHANGED`; Stage 5 retains ownership.

**Consequences:** stable content identity, explicit analysis identity that reflects Git behavior, deterministic dirty-tree behavior, no mixed-state reports, and honest treatment of worktree races. Full-report byte identity is conditional on pinned Git version; change-fact identity remains version-independent.
**Alternatives:** exclude Git version (rejected: hides behavioral differences); include tool versions in snapshot identity (rejected: unstable); two-dot default (rejected); read worktree through `git show` (rejected).

---

## ADR-026 — Change model and deterministic changed-symbol mapping

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** Git reports file-level statuses and line hunks. The actual Phase 1 `SymbolNode` fields are: `id`, `fileId`, `path`, `name`, `qualifiedName`, `kind`, `exported`, `defaultExport`, `startLine`, `startColumn`, `endLine`, `endColumn`, `startOffset`, `endOffset`, `signatureHash`, `bodyHash`. It has **no** signature span, export span, body span, ordinal, or cross-revision identity. Requiring `signatureHash` equality for initial matching would make signature changes unmatchable.\
**Decision:**

**Existing vs derived fields**
- Existing (Phase 1, unchanged): all fields listed above.
- Derived in Phase 2 (computed by the engine, never assumed present in Phase 1 artifacts): `ordinal`, `logicalSymbolKey`, optional `signatureRange`, `bodyRange`, `exportRange`, `rawPathDigest`, and cross-revision match certainty. `ordinal` is a deterministic disambiguation hint derived from `startOffset` order within a `(path association, qualifiedName, kind)` group. It is **not** an identity guarantee: inserting an overload or another same-kind symbol can shift ordinals.

**Logical symbol matching — two procedures**

*Same-path files (rawPathDigest equal):*
1. Group base and head symbols by `(rawPathDigest, qualifiedName, kind)`.
2. If exactly one candidate exists on each side and at least one of `signatureHash` or `bodyHash` is equal, match it (`confirmed`).
3. If exactly one candidate exists on each side but **both hashes differ**, the match is capped at `probable` with `confidenceBasis: "same-name-kind-only"` and emits `unstable-symbol-match`. Ordinal is not used to upgrade it.
4. If multiple candidates exist, pair deterministically by, in order: equal `signatureHash`, then equal `bodyHash`, then equal `ordinal` **only as a hint**.
5. A match made solely by ordinal, using no stable hash, or with any remaining tie emits `ambiguous-symbol-match` and is `inferred`; unpaired symbols become delete+add. Ordinal alone can **never** produce a `confirmed` match. No silent false match is allowed.

*Renamed files (Git R association):*
The Git R/C record is a **file-level** association: it supplies the old/new path pair only. Symbol identity is decided by the matching rules below and is never taken from Git's association.
1. Use the Git rename record to pair old and new paths; path-digest equality is **not** required.
2. Group symbols within the rename pair by `(qualifiedName, kind)`.
3. Apply the same pairing order as same-path matching, but cap confidence at `probable` because the file association is heuristic.
4. If both hashes differ, cap at `inferred` and emit `unstable-symbol-match`; ambiguous ties emit `rename-ambiguous`; unpaired symbols become delete+add.

*Copies:* copy detection is opt-in; copied symbols are added with `copySource`, never treated as changes to the source. A copy source does not become a rename pair.

**Hunk mapping**
- Each hunk is split into old-side deleted lines and new-side added lines. Deleted lines map to base symbols; added lines map to head symbols. The two matched symbol sets are then compared.
- Half-open ranges `[start, start + lines)` are used. For a zero-line hunk (pure insertion/deletion at a boundary), map the insertion point to the symbol containing it; deterministic rule: prefer `startLine <= N <= endLine + 1` for insertion and `startLine <= N <= endLine` for deletion.
- Innermost overlap wins: `startOffset desc`, then `endOffset asc`, then `kind`, then `symbolId`; other overlaps go into capped `alsoMatched`.

**Classification**
- Both sides matched: export flag differs → `export-changed`; `signatureHash` differs → `signature-changed`; `bodyHash` differs → `body-changed`; normalized hashes equal but raw text differs → `comment-only`; no observable difference → no symbol change.
- Base only → `symbol-deleted`; head only → `symbol-added`; no symbols on either side → `file-level` plus `unmapped-line-range` gap.
- Mode-only: same blob OID and path with mode differing → `mode-only-change`, no hunks, no symbol changes. If OID also differs, record `modeChanged` plus normal content changes.

**Rename/copy detection**
- Diff flags: `--find-renames=<renameThreshold>%`; optional `--find-copies=<copyThreshold>%` when enabled; `--find-copies-harder` disabled by default for cost. `-c diff.renameLimit=1000` pins inexact detection.
- Git reports one file-level rename/copy association per record. That association is authoritative for file pairing; ChangeImpact does not derive an independent candidate set. `rename-ambiguous` is emitted only when records actually contradict each other (duplicate source or destination association, or duplicate identical associations). Multiple copies from one source are not ambiguous.
- Similarity from raw status (`R100`, `C075`) is heuristic, not semantic proof. Exact renames may still be detected by Git above any detection limit. `maxRenameCandidates` remains in configuration and effective-limit hashing but is unused in Milestone 2.3 because no candidate discovery is performed.

**Certainty and internal tier weights**
- The report exposes only the `certainty` tier (`confirmed`, `probable`, `inferred`, `unknown`) and a human-readable `confidenceBasis` string.
- Numeric weights (`confirmed = 0.95`, `probable = 0.75`, `inferred = 0.50`, `unknown = 0.0`) are **internal engine ordering values only**. They are not serialized in `change-report@1.0`, are not statistical probabilities, are not calibrated, and must not be multiplied into risk scores.
- `unknown` mappings are reported as gaps, not scored.
- No mapping claims runtime execution.

**Stage 2 implementation note (Milestone 2.3):** raw diff is the sole source of file-level rename/copy identity; porcelain status is invoked with `--no-renames` so a second, potentially different rename matcher cannot influence results. The optional raw `M<n>` score is a dissimilarity value and is never exposed as similarity. Stage 2 does not perform symbol mapping.

**Consequences:** signature edits still match the same logical symbol; renames match without path-digest equality; ordinal shifts degrade gracefully to explicit ambiguity; evidence remains explainable and deterministic.
**Alternatives:** signatureHash-based initial match (rejected: cannot match signature changes); path digest in rename key (rejected: cannot match renames); unconditional ordinal identity (rejected: false matches after insertion); exposing numeric weights (rejected: probability misreading).

---

## ADR-027 — RawPath compatibility with Phase 1 manifests

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** Git paths are byte strings. The actual Phase 1 `ScanManifest` requires `ScannedFile.path: string`; `assertManifestPaths()` rejects empty/NUL paths and paths escaping the manifest root. A naive UTF-8 decode can lose invalid bytes, and escaped display strings can collide (for example literal `\x41` versus byte `0x41`).\
**Decision:** every Git path is `{ display, rawBase64, rawDigest }`:
- `rawBase64` is the authoritative byte identity; `rawDigest = sha256(raw bytes)`.
- RawPath represents POSIX-relative Git path bytes. Bytes that happen to resemble a Windows UNC or device prefix are still valid POSIX filenames and are preserved; Windows device/UNC and absolute-path rejection belongs to the filesystem/pathspec boundary (`validatePathspec`), not to RawPath.
- `display` is an **injective** POSIX-relative string suitable for `ScannedFile.path`:
  - decode valid UTF-8 subsequences as characters;
  - escape literal backslash as `\\`;
  - escape control characters as `\n`, `\r`, `\t`, or `\u00XX`;
  - escape each invalid UTF-8 byte as `\xNN`.
- Because escaping is injective, two different raw paths cannot produce the same display path. If the engine ever detects a display collision, it fails with `E_PATH_ESCAPE`/`path-collision` rather than merging identities.
- Phase 2 virtual manifests use `display` as `path`, so `analyzer-ts` and Phase 1 IDs remain unchanged. Phase 2 file changes, symbol changes, and evidence additionally carry `rawDigest`; IDs for Phase 2 artifacts derive from `rawDigest`, not from display alone.
- `display` is a representation for manifests, reports, diagnostics, and serialization; it is **not** the exclusion-filtering input. Filtering derives a decoded string from `rawBase64`: `decoded = rawBytes.toString("utf8")` (a leading U+FEFF is preserved) and validity is `Buffer.from(decoded, "utf8").equals(rawBytes)`. Valid UTF-8 matching uses `decoded`; invalid UTF-8 uses Node-compatible replacement decoding. The projection is not injective across raw paths (an invalid byte and a valid U+FFFD can decode alike), so filtering strings are never used for identity, equality, duplicate detection, or collision detection.
- For valid UTF-8 POSIX paths the filtering string reproduces Phase 1 matcher input. For invalid UTF-8 paths only matcher-input compatibility is claimed; string-based filesystem access cannot address the original bytes.
- Reject raw paths containing NUL, absolute paths, or `..` segments; cap raw path length (default 4096 bytes per path, hard maximum 8192).
- All Git pathspecs are passed as argv after `--`; no string is interpreted by a shell. Invalid-byte paths are never emitted raw into JSON or logs.
**Stage 2 implementation note (Milestone 2.3):** identity construction is separated from filesystem eligibility. `rawPathFromBytes()` performs Layer-2 identity construction (length/NUL/empty checks only) and accepts every structurally valid Git pathname byte sequence, including invalid UTF-8, backslashes, control bytes, absolute-looking names, `..` segments and Windows device names. Materialization eligibility stays at the filesystem boundary (Stage 5). The pure raw-diff and porcelain parsers use `rawPathFromBytes()` only after structural framing validation. `readTree()` also uses `rawPathFromBytes()` internally so pinned Git tree entries keep byte-exact identity; filesystem materialization still goes through `encodeRawPath()`/`validatePathspec()`.

**Consequences:** Phase 1 compatibility without collision or data loss; safe handling of unusual and invalid-byte paths.
**Alternatives:** UTF-8-only paths (rejected: data loss); shell quoting (rejected: injection); raw-byte display (rejected: invalid JSON); display-only IDs (rejected: collisions).

---

## ADR-028 — `change-report@1.0` schema boundary

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** Phase 1 established strict `graph-summary@1.0` and ADR-009 requires versioned, deterministic reports. Phase 2 introduces a distinct change report; later phases must not leak impact, risk, test, or AI fields into it. Confidence values are ordinal tier weights, not calibrated probabilities, so the schema must not present them as probabilities.\
**Decision:** add `change-report@1.0` in `@changeimpact/report`:
- includes `analysisId`, base/head `snapshotId`s, repository ID, base/head OIDs, `gitVersion`, effective content-affecting limits, counts, file changes, hunks, symbol changes, gaps, and evidence references; hard-failure limits are not serialized as report content but are enforced operationally;
- paths use ADR-027 `RawPath` fields (`display`, `rawBase64`, `rawDigest`); no absolute host paths;
- symbol changes carry only `certainty` and a human-readable `confidenceBasis`; numeric tier weights are internal engine values and are **not serialized**, preventing any interpretation as calibrated probability;
- all objects use `z.strictObject`; top-level and nested `impact`, `risk`, `testRecommendation`, `ai`, and `finding` fields are rejected;
- stable serialization as in Phase 1: sorted keys, pre-sorted arrays, no timestamps/host paths/source content;
- `graph-summary@1.0` remains unchanged and remains strict.
**Consequences:** a machine-checkable Phase 2 contract that cannot be confused with later impact/risk reports.
**Alternatives:** extend `graph-summary@1.0` (rejected: weakens Phase 1 contract); render directly from engine objects (rejected: coupling); call confidence a probability (rejected: uncalibrated).

---

## ADR-029 — Phase 2 resource limits and unsupported Git objects

**Status:** accepted\
**Date:** 2026-12-02\
**Context:** Git repositories can contain huge diffs, binaries, symlinks, submodules, and pathological paths. Phase 1 has file/entry/size/depth caps; Phase 2 needs concrete Git-specific bounds without weakening security tests. The analyzer still has no wall-clock timeout; the Git runner does.\
**Decision:** `GitConfigSchema` uses these defaults and hard maxima:

| Setting | Default | Hard maximum |
| --- | ---: | ---: |
| `commandTimeoutMs` | 30,000 | 300,000 |
| `maxOutputBytes` (per command stdout+stderr) | 64 MiB | 256 MiB |
| `maxPatchBytes` | 32 MiB | 128 MiB |
| `maxChangedFiles` | 5,000 | 50,000 |
| `maxHunks` | 50,000 | 500,000 |
| `maxHunkLines` | 100,000 | 1,000,000 |
| `maxBlobBytes` | 2 MiB | 1024 MiB (align with `ScanConfig.maxFileBytes`) |
| `maxSymbolMatchesPerHunk` | 16 | 256 |
| `maxRenameCandidates` | 8 | 64 |
| `renameThreshold` | 50% | 100% |
| `copyThreshold` | 80% | 100% |
| `detectCopies` | false | true |
| `worktreeConsistencyRetries` | 1 | 3 |
| raw path length | 4096 bytes | 8192 bytes |

Hard caps fail with `E_LIMIT_EXCEEDED`, `E_GIT_TIMEOUT`, or `E_GIT_UNSUPPORTED` and never yield a complete report. Per-object unsupported or weak-evidence cases become gaps: `binary-diff`, `symlink-change`, `submodule-unsupported`, `type-changed`, `mode-only-change`, `git-unknown-status`, `untracked-files-skipped`, `rename-ambiguous`, `ambiguous-symbol-match`, `unstable-symbol-match`, `staged-add-deleted-in-worktree`, `path-collision`. Unsupported paths reuse the existing `scan-error` gap with precise structured detail; no new error or gap code is introduced for that case. Effective limits that can change successful contents or gaps are `maxFileBytes`, `maxBlobBytes`, `maxGaps`, `maxSymbolMatchesPerHunk`, and `maxRenameCandidates`; they are hashed into `analysisId` per ADR-025 and recorded in report metadata.

Explicit rejection/failure: SHA-256 repositories, shallow clones without required bases, missing bases/merge-bases, unmerged indexes, worktrees/submodules, and repeated worktree changes during analysis (`E_GIT_WORKTREE_CHANGED`). Missing Git executable fails with `E_GIT_NOT_FOUND`.

**Stage 2 implementation note (Milestone 2.3):** `maxChangedFiles` is enforced independently for the raw diff parse and the porcelain parse; `rawPathBytes` is enforced per path against raw bytes. No new limit is introduced. Multiple best merge bases fail with the new `E_GIT_MERGE_BASE_AMBIGUOUS` code (zero bases keep `E_GIT_MERGE_BASE_NOT_FOUND`); the comparison-selection helper sorts OIDs in error details. A tracked status-only path whose kind cannot be established from raw mode evidence or pinned `readTree()` evidence emits the existing `scan-error` gap with `detail: "unclassified-path-kind"`; a demonstrated gitlink emits `submodule-unsupported`. `AnalysisGap` remains `{ code, filePath?, detail, count }` with no structured `reason` property; `ChangeImpactError.details` remains available for structured error markers.

Phase 1 scan caps continue to apply to virtual manifests; the absence of an analyzer wall-clock timeout remains an accepted limitation, not a Phase 2 weakening. Git version **is** an input to `analysisId` and is recorded in report metadata (ADR-025); hard-failure limits are not inputs. `maxRenameCandidates` remains in configuration and effective-limits hashing for forward compatibility but is unused in Milestone 2.3, which performs no independent candidate discovery.
**Consequences:** bounded, explicit resource behavior; unsupported cases are never silently coerced into symbol mappings.
**Alternatives:** no Git-specific caps (rejected: DoS); treating unsupported objects as ordinary files (rejected: fabricated mapping); supporting SHA-256 by assumption (rejected: unverified object-format behavior).
