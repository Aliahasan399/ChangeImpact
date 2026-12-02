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
