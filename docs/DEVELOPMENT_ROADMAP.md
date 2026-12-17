# Development Roadmap — ChangeImpact

Status: Phases 0–6 complete and CI-verified (Windows + Linux matrix); Phase 6 delivered under ADR-033 (Phase 5 under ADR-032)  
Rule: a milestone is complete only when its acceptance criteria and tests pass in CI on Windows and Linux.

## Phase summary

| Phase | Theme | Outcome | Depends on |
| --- | --- | --- | --- |
| 0 | Research & architecture | Validated stack, architecture, data model, roadmap | — |
| 1 | Repository intelligence | Deterministic file/symbol graph + summary | 0 |
| 2 | Git intelligence | Snapshots, diff parsing, changed-symbol mapping | 1 |
| 3 | Dependency & impact engine | Reverse traversal, findings, evidence, JSON report | 2 |
| 4 | Test & risk intelligence | Test recommendations, explainable risk, Markdown report | 3 |
| 5 | AI intelligence | Consent-gated, evidence-only explanations | 4 |
| 6 | Web dashboard + local API | Fastify API + Next.js dashboard, token auth, SSE, server AI (ADR-033) | 3 (API), 4, 5 |
| 7 | CLI & GitHub integration | CI gate, PR comments, check runs | 4 |
| 8 | Production hardening | Persistence, queue, observability, release | 6, 7 |

Phases 5 and 6 can run in parallel after Phase 4. Phase 7 depends on Phase 4 and API stability.

---

## Phase 0 — Research and architecture

**Status: complete (2026-12-02).**

### Objectives
- Validate the product, stack, architecture, data model, security posture, and roadmap.

### Deliverables
- `README.md`
- `docs/product/PRODUCT_REQUIREMENTS.md`
- `docs/architecture/SYSTEM_ARCHITECTURE.md`
- `docs/architecture/ANALYSIS_ENGINE.md`
- `docs/architecture/DATA_MODEL.md`
- `docs/architecture/SECURITY.md`
- `docs/architecture/TECH_STACK.md`
- `docs/COMPETITOR_RESEARCH.md`
- `docs/DEVELOPMENT_ROADMAP.md`
- `docs/decisions/ARCHITECTURE_DECISIONS.md`

### Acceptance
- Every proposed stack choice is either validated with a current source or explicitly deferred.
- Architecture defines engine/surface boundaries and evidence model.
- Security controls cover Git, filesystem, AI, and server threats.
- Roadmap phases have testable acceptance criteria.

---

## Phase 1 — Repository intelligence

**Status: implemented and CI-verified (Windows + Linux matrix).**

### Scope

**Phase 1 is repository intelligence only.** It proves that a JavaScript/TypeScript repository can be discovered, loaded, parsed, and modeled deterministically. It does **not** compare revisions or interpret a change.

In scope:

- safe file discovery and path containment
- JavaScript/TypeScript project loading
- import/export extraction
- symbol extraction
- dependency graph construction
- deterministic JSON output
- golden and security tests

Out of scope (not scaffolded, not stubbed as working):

- Git diff/snapshot intelligence
- impact traversal or affected-node classification
- test-to-code recommendations and coverage mapping
- risk scoring or risk fields in the report
- AI explanations
- database, HTTP API, Redis/BullMQ, dashboard
- Git integration, PR comments, background jobs

Test files may be classified as metadata, but no recommendation engine is built.

### Objectives
Prove that a JS/TS repository can be scanned and modeled deterministically, with no Git diff, no impact analysis, no risk, and no UI.

### Deliverables
1. pnpm + Turborepo workspace scaffold with strict TS 6.0.3.
2. `@changeimpact/core`: pure domain types, IDs, `Result`/error types, Zod config schema, graph interfaces. No filesystem/process access.
3. `@changeimpact/repo-intel`:
   - canonical root/path containment
   - bounded walker with ignore rules and caps
   - language classification (TS/TSX/JS/JSX)
   - test-file classification (metadata only)
   - binary/size detection
   - deterministic scan manifest + scan gaps
4. `@changeimpact/analyzer-ts`:
   - consume the scan manifest
   - root tsconfig loading; per-package project grouping/project references deferred (ADR-022)
   - import/export/require/literal dynamic-import extraction
   - symbol extraction and reference edges (initial, unoptimized)
   - module resolution and graph construction
   - gap reporting
5. CLI composition root: `runScan()` calls `repo-intel` → `analyzer-ts` → `report` and produces `AnalysisArtifacts` with **no Git, diff, impact, test recommendation, or risk stage** (ADR-020). `@changeimpact/engine` is deferred to Phase 2.
6. `@changeimpact/report`: `graph-summary@1.0` JSON schema + deterministic serializer.
7. `apps/cli`: `changeimpact scan <path> --format json|text --out <file>`.
8. Fixture repo A (single package) and Fixture repo B (workspace) with known expected edges.

### Technical tasks
- Scaffold `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, ESLint flat config, Vitest projects.
- Implement bounded walker with canonical path checks, symlink/junction policy, and caps in `repo-intel`.
- Implement `ts.Program` loading for single and referenced projects in `analyzer-ts`.
- Implement import/export/require/dynamic-import extraction with resolution status.
- Implement symbol table for declarations and compiler-resolved references.
- Implement deterministic sorting/ID generation.
- Implement graph-summary schema and golden test harness.
- Add CLI formatting and exit codes (`0` success, `2` usage, `3` analysis failure; no policy threshold yet).
- Assert that the Phase 1 report schema has no `risk`, `impact`, `diff`, or `testRecommendation` fields.

### Dependencies
- Phase 0 decisions, especially ADR-002 (TS 6), ADR-003/ADR-021 (allowlist compiler host), ADR-016 (path selection), ADR-017 (repo-intel boundary), ADR-018 (Phase 1 scope), ADR-020 (CLI composition root), ADR-022 (single root tsconfig).
- No Git intelligence, database, queue, API, AI, or network.

### Acceptance criteria
- Fixture A: all static import edges match the expected set exactly; unresolved specifiers appear as gaps.
- Fixture B: workspace packages resolve; `paths` aliases resolve; re-exports resolve.
- Determinism: two runs produce identical JSON bytes.
- Caps: a synthetic 25k-file tree fails with `E_LIMIT_EXCEEDED`, not OOM.
- Windows and Linux CI pass.
- `changeimpact scan` works with no config file and no network.
- Output contains only repository-intelligence fields; no risk score, impact classification, diff, or test recommendation is emitted.

### Required tests
- Unit: walker ignores, language detection, import kinds, symbol kinds, ID stability, manifest determinism.
- Integration: fixtures A/B end-to-end with golden JSON.
- Security: symlink and Windows junction/reparse point outside root skipped; path escape rejected; oversized/binary files gapped.
- Contract: graph-summary schema rejects risk/impact/diff/test-recommendation fields.
- Performance smoke: fixture with 1,000 files completes under 30 s.

### Risks
- TypeScript 6 Compiler API and manifest allowlist-host edge cases.
- Reference extraction cost; may need node budget in Phase 1.
- Windows path/case and junction behavior.
- Monorepo `exports` resolution differences.

---

## Phase 2 — Git intelligence

**Git intelligence starts here.** Phase 1 does not implement or scaffold Git execution. Phase 2 design is governed by ADR-023–ADR-030.

**Status: implemented.** All Phase 2 deliverables are merged and CI-verified on the 4-leg Git matrix (snapshots/identity, T0–T8 diff pipeline, engine composition, M2-4 symbol mapping, M2-5 working-tree capture, M2-6 virtual scanning, M2-7 `change-report@1.0` builder + `changes` CLI + Fixture Repo C golden).

### Objectives
Create reproducible snapshots and map a real diff to changed files and symbols without executing repository code, while keeping Phase 1 behavior and `graph-summary@1.0` unchanged.

### Deliverables
1. `@changeimpact/git-intel`:
   - layered hardened Git runner (global options, environment sanitization, subcommand-specific options)
   - repository identity, object-format check, and SHA-256 rejection
   - `treeDigest`, `snapshotId`, `analysisId` (ADR-025)
   - tree inspection, blob content retrieval, raw diff and hunk parsing
2. `@changeimpact/engine`:
   - move `runScan()` unchanged from CLI
   - `runChangeAnalysis()` composition
   - derived symbol keys and old/new-side hunk mapping (ADR-026)
3. `@changeimpact/repo-intel`: `scanVirtualFiles()` for in-memory Git blobs using Phase 1 caps and ADR-027 display paths
4. `@changeimpact/report`: strict `change-report@1.0`; Phase 1 schema untouched
5. CLI: `changeimpact changes --base <ref> --head <ref> --format json|text`.
6. Fixture repo C: add/delete/modify/rename/copy/signature/body/export/comment-only/mode-only/binary/unusual-filename/dirty-worktree history.

### Technical tasks
- Build argv in three layers; assert exact argv per subcommand; reject SHA-256 repos.
- Parse `--raw -z` statuses; Stage 3 retains exact record spans, preflights blob sizes (BigInt), and retrieves `--unified=0` hunks via stdin-fed `diff-pairs` (ADR-030); CRLF/no-newline handling.
- Define exact WORKING_TREE semantics for committed, staged, unstaged, deleted, and untracked files; implement retry-then-fail consistency.
- Compute logical symbol keys without requiring `signatureHash` equality; use separate same-path and Git-rename-pair procedures; treat `ordinal` as a hint only.
- Map old-side deletions and new-side additions separately; emit explicit `ambiguous-symbol-match` / `rename-ambiguous` gaps instead of silent false matches.
- Expose only `certainty` and `confidenceBasis`; keep numeric tier weights internal to the engine.
- Include normalized Git version in `analysisId` and report metadata (ADR-025). Git floors are declared in ADR-030 §2 (Windows ≥2.55.0, Linux ≥2.50.0, ABI-checked via `version --build-options`); oldest-version CI evidence is a Gate C (T8) verification duty.
- Treat captured worktree bytes as authoritative; implement before/after mutation detection, not an atomic-snapshot claim.
- Apply ADR-029 + ADR-030 §§11–12 resource defaults/maxima (including `maxTotalBlobBytes` 512 MiB/4 GiB, hard-failure only and excluded from `analysisId`); emit explicit gaps for unsupported objects.

### Implementation sequencing (Milestone 2.3)

Milestone 2.3 is gated. Stage 0 records the approved decisions in the ADRs and architecture documents. Stage 1 is implemented and accepted; it isolates the TypeScript analyzer host from live repository directory discovery and realpath, deriving both from the validated scan manifest while preserving the manifest allowlist and TypeScript library access. Stage 2 is implemented and merged (`feat/m2.3-stage2-raw-diff-porcelain`, PR #2; Gate A bounded-settlement fix PR #3): byte-preserving raw diff and porcelain parsers, exact hardened-runner command shapes, merge-base `--all` retrieval with `E_GIT_MERGE_BASE_AMBIGUOUS`, gitlink evidence via existing `readTree()`, and explicit non-atomic worktree metadata. Stage 3 is implemented and merged (Gate B PR #4; Gate C T0–T8 via PRs #5–#13, including the pinned Git CI matrix), and Stage 4 engine composition (`runChangeAnalysis()`) is implemented in `@changeimpact/engine` with real-Git end-to-end tests. Corrected sequence (ADR-030): Gate A → Gate B → Gate C; T0 ABI/format floors, realpath/cache, streaming runner, allowlist → T1 spans/integrity → T2 Phase-1 compatibility → T3 preflight → T4 config → T5 feed → T6 serializers/grammar/decoders/bijection → T7 assembly → T8 CI matrix (Ubuntu {2.50.0, current}, Windows {2.55.0, current}). Stages 4–7 are implemented and merged: Stage 4 engine composition (PR #14), M2-4 changed-symbol mapping (PR #15), M2-5 working-tree capture and consistency (PR #16), M2-6 virtual scanning and base/head analysis (PR #17), and Stage 7/M2-7 `change-report@1.0` builder/serializer, `changes` CLI, and Fixture Repo C golden (this milestone). O-1 is resolved by ADR-030 §2 (platform floors declared); CI proof is provided by the T8 matrix.

### Dependencies
- Phase 1 symbol model and strict `graph-summary@1.0`.
- Human approval: ADR-023–ADR-029 accepted; ADR-030 architecture approval (Gate A) completed 2026-12-10. Gate B is the documentation landing process; Gate C implementation requires its own separate explicit authorization.

### Acceptance criteria
- Fixture C: changed symbols and change kinds match exactly; signature changes still match the logical symbol via same-path pairing.
- Renames match via the Git rename association without requiring path-digest equality; rename without content change is `renamed`, not delete+add; copies are opt-in and labeled.
- Inserting an overload or same-kind symbol produces explicit ambiguity or correct hash-based pairing, never a silent false match.
- Mode-only changes are detected from old/new mode + blob OID and produce no symbol change.
- Invalid UTF-8 and backslash-containing filenames preserve raw identity and injective display without collisions; invalid UTF-8 filtering claims matcher-input compatibility only, not filesystem-capture parity.
- WORKING_TREE staged/unstaged/deleted/untracked states are represented exactly; captured bytes are authoritative; mixed-state analysis retries then fails cleanly.
- Malicious Git config cannot execute hooks, external diff, textconv, or pagers; exact argv tests pass.
- SHA-256 repositories fail with `E_GIT_UNSUPPORTED`.
- `treeDigest`, `snapshotId`, `analysisId` use exact ADR-025 inputs; snapshot identity excludes tooling and Git versions, `analysisId` includes Git version and content-affecting effective limits; only `certainty`/`confidenceBasis` are serialized.
- Change reports are deterministic for a given `analysisId`; full-report byte identity requires the same Git version, which CI pins for golden tests. Version-independent `changeDigest` equality is asserted separately. `graph-summary@1.0` remains strict and unchanged.
- `analysisId` includes Git version and content-affecting effective limits; hard-limit exhaustion yields typed incomplete/failure results and never a complete report.
- Git timeouts/caps fail with typed errors; no process remains after timeout.

### Required tests
- Unit: layered argv, env sanitization, ref/path validation, raw status parser, hunk parser, same-path/rename symbol matching, overload insertion and ordinal shift, old/new-side mapping, internal-only tier weights, exact hash inputs/exclusions. Stage 3 fixtures per ADR-030 §29 (merge-blocking).
- Integration: fixture C golden change report; dirty-tree scenarios; virtual manifest equivalence; cross-Git-version report equality.
- Security: ext-diff, textconv, hooks, pager, `core.fsmonitor`, unusual refs/filenames, Windows junctions/reparse points, path escape, timeout/output caps, SHA-256 rejection.
- Adversarial: malformed hunks, ambiguous renames, ordinal collisions, worktree mutation during analysis, invalid UTF-8 paths.
- Cross-platform: line endings, path separators, case-only rename behavior.

### Risks
- Git output differences across versions.
- Shallow clones/CI fetch depth.
- Ambiguous symbol mapping for heavily edited files.
- Framework and nested tsconfig behavior remains deferred (ADR-022).
- Submodules/worktrees explicitly unsupported; fail clearly.

---

## Phase 3 — Dependency and impact engine

### Objectives
Produce the first real blast-radius report: direct/transitive findings, evidence paths, confidence, and gaps.

**Status: implemented.** M3-1/M3-2 deterministic reverse traversal in the engine (`runChangeAnalysis().impact`), M3-3 strict `impact-report@1.0` + `analyze` CLI, and M3-4 Fixture Repo D golden, property/security tests, and tracked benchmarks (`docs/PERFORMANCE.md`: 1k files ~8s, 5k ~21s local — targets met) are merged. M3-4 also fixed two correctness/performance issues found by the benchmark: `ls-tree --long` size-column parsing (blob sizes were silently 0) and per-blob process spawns (replaced with verified `cat-file --batch` streaming).

### Deliverables
1. Reverse graph indexes and deterministic level-by-level BFS traversal.
2. Impact findings with `direct`/`transitive`/`public-surface`/`test-only`/`unknown`.
3. Deterministic primary evidence-path selection (shortest → highest bottleneck → edge-ID order) and `FindingEvidence` ordering.
4. `impact-report@1.0` JSON schema (findings + evidence + gaps).
5. CLI: `changeimpact analyze --base <ref> [--head <ref>] --format json --out report.json`.
6. Fixture repo D: realistic app with barrels, aliases, cycles, dynamic import, and a public package entry.

### Technical tasks
- Build reverse adjacency once; stable tie-breaking.
- Implement shortest-path-first selection with bottleneck and edge-ID tie-breaks; cycle-safe traversal.
- Implement depth/node limits with `traversal-truncated` gaps.
- Attribute findings to seeds and the selected primary path; do not persist alternative paths in v1; deduplicate.
- Implement evidence extraction for every hop (import specifier, symbol reference span, hunk).
- Implement report assembly and schema validation.
- Add `--fail-on` policy scaffold (wired in Phase 7).
- Add benchmarks for 1k/5k/10k-file synthetic repos.

### Dependencies
- Phases 1–2.
- ADR-004 (custom graph), ADR-008 (evidence/confidence).

### Acceptance criteria
- Fixture D: expected direct and transitive sets match exactly; each finding has ≥1 evidence path.
- Equal-length paths select the highest-bottleneck path; equal bottlenecks select the lexicographically smallest edge-ID sequence; alternative paths are not persisted.
- A dynamic import edge appears under gaps, never as a confirmed finding.
- Cycle fixture terminates and reports each node once.
- Depth limit produces a gap and does not silently truncate.
- Report JSON validates against schema 1.0 and is byte-identical across runs.
- 1k-file fixture completes < 60 s; 5k-file target measured and recorded (PRD target ≤ 180 s).

### Required tests
- Unit: BFS order, shortest-path selection, equal-length bottleneck preference, edge-ID tie-break, cycle handling, dedup, sorting.
- Integration: fixture D golden report.
- Property: reverse/forward edge mirror; traversal termination; selected path is shortest and maximal-bottleneck among shortest paths; alternatives are not persisted.
- Security: a path in the report never escapes the repo.
- Performance: benchmark script tracked in CI (non-blocking initially).

### Risks
- Graph accuracy on real-world barrels/re-exports.
- Memory on large monorepos.
- Evidence path explosion; cap path length and deduplicate.
- Over-reporting transitive noise; needs ranking in Phase 4.

---

## Phase 4 — Test intelligence and risk assessment

### Objectives
Turn findings into actionable priorities: which tests to run, what is untested, and why a finding is risky. Risk scoring is introduced here and remains provisional.

**Status: implemented.** P4-0 design (ADR-031), P4-1 test discovery/mapping, P4-2 coverage ingestion, P4-3 per-finding `risk-model/0.1`, P4-4 (`impact-report@1.1`, Markdown renderer, `analyze --format md/--coverage/--fail-on`), and P4-5 Fixture Repo E (hand-authored ground truth, golden JSON/Markdown, calibration monotonicity experiments, benchmark re-measure in `docs/PERFORMANCE.md`) are implemented.

### Deliverables
1. Test discovery hardening and test-to-code mapping tiers.
2. `test-gap` findings and recommendations with reasons.
3. Explainable **per-finding** risk model `0.x` (provisional) with factor breakdown and calibration notes.
4. Markdown report renderer (summary, changes, findings, tests, gaps, evidence appendix).
5. CLI: `changeimpact analyze --format md`, `--fail-on low|medium|high|critical`.
6. Fixture repo E with known test coverage/mapping; optional coverage JSON input.

### Scope rules
- One `RiskAssessment` per `ImpactFinding`; no single repository/change-set risk score in v1.
- Analysis summaries may aggregate counts by band; aggregates are not a second risk model.
- Weights, normalization caps, and band thresholds are **provisional** until the fixture corpus calibration is documented.
- Risk must not be implemented, scaffolded, or emitted in Phase 1.

### Technical tasks
- Implement convention mapping and framework detection.
- Parse optional Istanbul/V8 coverage JSON; map lines to symbols; label runtime-observed.
- Implement factor calculations with provisional weights; handle missing historical churn via the reduced model.
- Record and decide normalization/calibration questions from ANALYSIS_ENGINE §11.4 (ADR-031; validation in P4-5).
- Add risk model versioning (`risk-model/0.x`) and golden arithmetic tests.
- Implement Markdown escaping and stable section ordering.
- Add `--fail-on` exit code behavior and summary line.

### Dependencies
- Phase 3 findings/evidence.
- Risk weights require fixture calibration; document changes in ADR-011 or a successor ADR.

### Acceptance criteria
- Fixture E: recommended tests match expected tiers; untested affected nodes are listed.
- Every risk score belongs to exactly one finding, has factors summing to the score within rounding, and has ≥1 evidence ID.
- No analysis-level risk score is emitted.
- Markdown report renders all required sections and contains no absolute paths.
- `--fail-on high` exits 1 when a high finding exists, 0 otherwise.
- Coverage input is validated; malformed input fails with a typed error, not a crash.

### Required tests
- Unit: tier mapping, coverage mapping, each risk factor, band thresholds, reduced model.
- Integration: fixture E golden JSON + Markdown snapshot.
- Contract: report schema 1.0 stays backward compatible (Phase 4 emits `impact-report@1.1` per ADR-031; the 1.1 parser still accepts 1.0 documents).
- Security: Markdown injection from file names is escaped.

### Risks
- Test conventions vary widely; precision may be low without coverage.
- Risk weights are subjective until calibrated; avoid overclaiming.
- Coverage formats drift; version the parser.

---

## Phase 5 — AI intelligence

**Status: implemented.** Consent-gated, evidence-only explanations via `@changeimpact/ai` (ADR-032): provider interface + OpenAI-compatible remote/local adapters with pinned-DNS SSRF transport, four-gate recorded consent with revocation, allowlisted single-finding payloads with redaction and byte caps, versioned prompt registry with citation validation, deterministic fallback, `ai-explanation@1.0` artifacts separate from report hashes, and the `explain`/`ai consent`/`ai revoke` CLI. The deterministic engine remains network-free; AI can never alter findings, evidence, or risk. Acceptance: AI off by default with a rejecting-network proof; no-consent `explain --allow-ai` fails `E_AI_CONSENT_REQUIRED` with zero provider calls; payloads contain no full files/`.env`/absolute paths and respect the consented budget; unknown/cross-finding citations reject; adversarial evaluation corpus holds structural invariants at 100% (see `packages/ai/test/evaluation.test.ts`); user guide in `docs/ai-explanations.md`. No live provider is contacted in tests or CI.

### Objectives
Add optional explanations that improve comprehension without compromising evidence or privacy.

### Deliverables
1. `@changeimpact/ai`: provider interface, OpenAI-compatible adapter, local-endpoint option.
2. Consent model and recorded consent (CLI flag + config; server policy later).
3. Payload builder with allowlist/redaction and size caps.
4. Evidence-citation validator; reject unknown IDs.
5. CLI: `changeimpact explain --run <report.json> --finding <id>`.
6. Prompt/version registry and evaluation fixtures (no real secrets).

### Technical tasks
- Define `ExplanationProvider` interface and error taxonomy.
- Implement consent check before any network call.
- Implement redaction and payload preview (`--dry-run` prints the payload).
- Implement response schema (summary, mechanism, risk rationale, citations).
- Implement deterministic fallback text when AI is disabled.
- Add tests with a mock provider; no live API in CI.

### Dependencies
- Phase 4 report model.
- ADR-007 (AI boundaries), SECURITY §8.

### Acceptance criteria
- With AI disabled (default), no network calls are made (test asserts a rejecting HTTP agent).
- Without consent, `explain` returns `E_AI_CONSENT_REQUIRED`.
- Payload contains no full files, no `.env`, no absolute paths; size ≤ configured cap.
- Mock response citing an unknown evidence ID is rejected.
- Explanations never alter scores/findings; report hash excludes them.

### Required tests
- Unit: consent, redaction, payload allowlist, citation validation.
- Integration: mock provider happy path + malformed/oversized/timeout responses.
- Security: prompt-injection fixture cannot change output schema or add IDs.

### Risks
- Provider API drift; isolate behind adapter.
- Latency/cost; make explanations per-finding, not per-run.
- Users may over-trust AI text; UI/CLI labeling is mandatory.

---

## Phase 6 — Web dashboard

**Status: complete (P6-0…P6-7, PRs #35–#42, final merge `709bb19`).** Standalone Fastify API + Next.js dashboard over validated reports; file-backed local storage adapter behind interfaces (PostgreSQL/Prisma remains Phase 8); token auth with scopes and single-workspace isolation; SSE progress; bounded server-side graph projection; server-side AI consent kept disabled by default. See [PHASE6_IMPLEMENTATION_REPORT.md](PHASE6_IMPLEMENTATION_REPORT.md).

### Objectives
Make reports explorable without reading JSON: runs, findings, evidence, graph.

### Deliverables
1. `apps/api` Fastify service with the endpoints in SYSTEM_ARCHITECTURE §7.
2. `apps/web` Next.js 16 App Router:
   - run list and status
   - summary dashboard
   - findings table with filters
   - finding detail with evidence path
   - graph explorer (React Flow) with bounded projection
3. Auth (local token) and SSE progress.
4. Playwright smoke tests.

### Technical tasks
- Implement API schemas with Zod, Problem+JSON, pagination, idempotency.
- Implement SSE with heartbeat and reconnect semantics.
- Implement server-side graph projection and layout hints.
- Implement accessible tables/filters (keyboard, ARIA, contrast).
- Add loading/empty/error states for every view.
- Add API integration tests with `inject()`; web E2E with Playwright.

### Dependencies
- Phase 3 report model; Phase 4 filters/risk.
- ADR-010 (Next/Fastify split).

### Acceptance criteria
- A run created via API appears in the UI with correct counts.
- Findings filter by severity/classification/confidence; pagination is stable.
- Finding detail renders the evidence path and citations.
- Graph explorer never renders more than the configured node cap.
- Auth missing/invalid returns 401; cross-workspace access returns 404.
- Lighthouse accessibility ≥ 95 on core pages; keyboard-only flow works.

### Required tests
- API contract tests; SSE test; pagination test.
- Playwright: analyze fixture → view summary → filter → open finding → graph.
- Accessibility: axe checks on pages.

### Risks
- UI scope creep; keep read-only.
- Graph rendering performance; server-side caps.
- Auth model complexity; local token first.

---

## Phase 7 — CLI and GitHub integration

**Status: complete (P7-0…P7-5, PRs #43–#48, final merge `66b62fd`).** CLI production polish (safe config discovery, `init`, `--changed-only`, `--include/--exclude`, `--no-network`), GitHub App package with JWT/installation tokens, signed webhook + durable inbox, registered-local-mirror snapshot analysis, one idempotent PR comment + Check Run, Fixture Repo F, and a version-pinned GitHub Actions CI-gate example. No Phase 8 infrastructure. See [PHASE7_IMPLEMENTATION_REPORT.md](PHASE7_IMPLEMENTATION_REPORT.md).

### Objectives
Make ChangeImpact a CI gate and a PR reviewer.

### Deliverables
1. CLI production polish: config file, `init`, output formats, exit codes, GitHub Actions example.
2. GitHub App:
   - webhook endpoint with signature verification
   - PR analysis job
   - one idempotent comment + check run
   - installation token handling
3. `integrations/github` package with renderer for PR comments.
4. Fixture repo F: simulated PR payloads for tests.

### Technical tasks
- Implement config discovery (`changeimpact.config.ts/json`) and validation.
- Implement `--fail-on`, `--changed-only`, `--include/--exclude`, `--no-network`.
- Implement GitHub App auth, webhook dedupe, comment upsert, check annotations.
- Implement Markdown-safe PR rendering (escape code fences/paths).
- Add contract tests with recorded webhook fixtures.

### Dependencies
- Phase 4 reports; Phase 6 API for hosted mode.
- GitHub App registration (external prerequisite).

### Acceptance criteria
- CI example fails on a high finding and passes on a clean diff.
- Webhook with invalid signature is rejected; duplicate delivery creates one comment.
- PR comment contains summary, top findings, tests, gaps, and a report link.
- App requests only documented permissions; no contents write.
- API outage does not block CLI usage.

### Required tests
- CLI E2E on fixture repos.
- GitHub signature/dedupe/upsert tests with mocked API.
- Markdown injection tests.

### Risks
- GitHub API/rate-limit changes.
- PR comment noise; one comment per run, update in place.
- Self-hosted networking/credentials.

---

## Phase 8 — Production hardening and release

**Status: implementation complete (P8-0–P8-10 merged); P8-11 final release PR in progress — tag `v1.0.0` and GitHub Release verification follow on merge (ADR-035).** PostgreSQL 17 + Prisma 7.10.1 persistence behind the server-store interface (file adapter retained for local/CLI token mode), Redis + BullMQ workers with transactional outbox, Pino observability + metrics, Docker/Compose, npm CLI packaging, SBOM/provenance, backup/restore, load verification (p95 < 300 ms @ 50 RPS reads), and the v1.0.0 release implementation are delivered. Merged milestones: P8-0 ADR/design (PR #50), P8-1 PostgreSQL store (PR #51), P8-2 file-store migration (PR #52), P8-3 BullMQ worker/relay (PR #53), P8-4 reliability/leases/cancel/retry (PR #54), P8-5 observability/audit/retention (PR #55), P8-6 Docker/Compose + follow-up (PR #56/#57), P8-7 CLI npm packaging + single-binary evaluation (PR #58), P8-8 supply chain/release workflow (PR #59), P8-9 backup/restore (PR #60), P8-10 load gate + clean-install verification (PR #61); P8-11 final release docs are in review, with tag/GitHub Release execution and final ledger evidence recorded after merge. CI load gate: p50 3.68 ms, p95 5.02 ms, p99 7.94 ms at 50 RPS, 0 errors (target p95 < 300 ms). Single-tenant default; local-first CLI unchanged. **External prerequisite:** npm publication of `@changeimpact/cli@1.0.0` requires operator configuration of the `@changeimpact` scope and trusted publishers; the GitHub Release is produced by the tag workflow. See [PHASE8_IMPLEMENTATION_REPORT.md](PHASE8_IMPLEMENTATION_REPORT.md).

### Objectives
Ship a reliable, observable, secure v1 with server mode and documentation.

### Deliverables
1. PostgreSQL persistence + Prisma migrations for runs/reports.
2. BullMQ worker and Redis queue for async runs.
3. Observability: pino redaction, metrics, run correlation, health checks.
4. Packaging: CLI npm package (and evaluation of single binary), Docker images, Compose.
5. CI: lint, typecheck, unit/integration, security scans, license audit, SBOM, provenance.
6. Docs: quickstart, CLI reference, API reference, self-hosting, privacy, troubleshooting.
7. Release checklist and rollback plan.

### Technical tasks
- Implement repositories/runs persistence with workspace scoping.
- Implement queue, retries, cancellation, dead letter.
- Implement retention/cleanup jobs.
- Add load tests for API and worker.
- Add backup/restore docs and migration rollback.
- Telemetry **off by default**: v1 ships log/metric export surfaces only, no external telemetry sink (ADR-035 A14).
- Publish signed packages with provenance.

### Dependencies
- Phases 5–7.

### Acceptance criteria
- Server processes a run end-to-end through the queue with progress and persistence.
- Kill/restart worker resumes or fails cleanly; no duplicate comments.
- p95 API latency < 300 ms for reads at 50 RPS (benchmark environment documented).
- Security checklist in SECURITY §14 passes.
- Clean install on Windows/macOS/Linux from docs only.
- Release includes SBOM and provenance attestations.

### Required tests
- Migration up tests on a disposable Postgres + tested restore-to-previous-version drill (ADR-035 A14: Prisma has no automatic down migrations; backup restore is the authoritative rollback).
- Queue retry/cancel/dead-letter tests.
- Load test for reads and run creation.
- Disaster recovery: restore backup and verify a report.

### Risks
- Operational complexity; keep single-tenant default.
- Schema migration safety; expand/contract pattern.
- Cost of hosting; local-first remains the primary mode.

---

## Cross-phase engineering gates

Every phase must satisfy:

1. `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:integration` green on Windows and Linux.
2. Coverage ≥ 80% for changed packages (lines/branches), with justified exceptions.
3. No new dependency without a stack decision note.
4. No `any` in exported APIs; Zod validation at boundaries.
5. Determinism test passes for all fixtures.
6. Security tests relevant to the phase pass.
7. Docs updated in the same PR.
8. Performance numbers recorded in the phase report.

## First milestone recommendation

Start **Phase 1** with a narrow vertical slice:

1. Scaffold the workspace and core types.
2. Implement `scanRepository()` for a single-package fixture (imports + symbols).
3. Emit a deterministic `graph-summary` JSON via the CLI.
4. Add Fixture A golden tests + Windows/Linux CI.

Do not start Phase 2 until Phase 1 acceptance criteria pass. The engine, not the UI, is the product's foundation.

---

## Phase 6 — Local API + web dashboard (ADR-033)

**Status: complete.** Milestones: P6-0 design (ADR-033 + R-A…R-L), P6-1 API
foundation + token auth + repository registration, P6-2 run lifecycle +
SSE + idempotency + recovery, P6-3 query API (findings/detail/evidence/
reports/graph), P6-4 Next.js web foundation (HttpOnly session proxy, runs
dashboard), P6-5 findings/evidence/graph UI, P6-6 live SSE + Settings +
server-side AI consent/explanations, P6-7 Playwright/axe/Lighthouse gates +
docs. Each milestone shipped as its own reviewed, CI-verified merge-commit
PR. Phase 7 (GitHub App) and Phase 8 (PostgreSQL/queue/multi-tenant) were
explicitly excluded; the file-backed store is the documented transitional
persistence with a Phase-8 swap path. Details:
[phase6-server-guide.md](phase6-server-guide.md),
[PHASE6_IMPLEMENTATION_REPORT.md](PHASE6_IMPLEMENTATION_REPORT.md).
