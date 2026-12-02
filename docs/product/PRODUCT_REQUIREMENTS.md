# Product Requirements — ChangeImpact

Status: Phase 0 baseline  
Owner: Product/Architecture  
Last updated: 2026-12-02

## 1. Problem

Developers routinely change code without a reliable, fast answer to "what else does this touch?" Existing signals are fragmented:

- IDEs show references for opened files, not a change set.
- Test suites are run wholesale because teams do not know which tests matter.
- Monorepo build tools know project-level task dependencies, not symbol-level impact.
- Security scanners find vulnerability classes, not the downstream consumers of a changed API.
- AI assistants can summarize a diff but cannot prove a dependency graph and often invent relationships.

The cost is predictable: missed consumers, under-tested merges, slow CI, and reviewers who approve changes they cannot contextualize.

## 2. Product

ChangeImpact analyzes a Git change set against a repository snapshot and produces an **impact report** containing:

- Changed files and changed symbols.
- Direct and transitive dependents, with the relationship path that connects each one.
- Public API/package surface exposure.
- Ranked test recommendations.
- An explainable risk score per finding.
- Explicit unknowns and coverage gaps.
- Evidence for every claim.

The deterministic engine works without AI. AI is an optional explanation layer over verified findings.

## 3. Target users

| Persona | Job to be done | Primary surface |
| --- | --- | --- |
| Application developer | "Will my change break something? What should I test?" | CLI, IDE-adjacent local report |
| Reviewer / tech lead | "Can I trust this PR? What is the blast radius?" | PR comment, web report |
| Monorepo/platform engineer | "Which packages and teams are affected?" | CLI, CI gate, API |
| Engineering manager | "Where is change risk concentrated?" | Dashboard (later) |
| Security/quality engineer | "Does this change touch a sensitive boundary?" | API/report evidence export |

## 4. Jobs and use cases

### UC-1 Local pre-commit impact check
A developer runs `changeimpact analyze --base main` before pushing. They get affected files/symbols, recommended tests, and a risk summary in under a minute for a mid-size repository.

### UC-2 Pull request gate
CI runs ChangeImpact on a PR. The process exits non-zero when findings exceed a configured threshold (`--fail-on high`), and uploads a JSON/Markdown report artifact.

### UC-3 PR review comment
The GitHub App posts or updates one comment summarizing changed symbols, high-risk dependents, recommended tests, and known gaps. It links to the full report.

### UC-4 Investigation
An engineer opens the web dashboard, selects a run, filters findings by confidence/risk/type, explores the dependency graph around a finding, and reads the evidence path.

### UC-5 Explain a finding (optional)
With explicit consent, the user asks for a plain-language explanation. The AI receives only the verified finding, evidence path, and redacted snippets — never the whole repository — and must cite evidence IDs.

## 5. Scope

### 5.1 MVP (Phases 1–4)

- Git repository snapshot and change-set analysis.
- JavaScript/TypeScript file, import/export, and symbol graphs.
- Direct/transitive reverse-dependency impact.
- Test discovery and static test-to-code mapping.
- Deterministic, explainable risk scoring.
- JSON and Markdown reports.
- CLI with CI-friendly exit codes.
- No database, no queue, no network required.

### 5.2 Later (Phases 5–8)

- Optional AI explanations.
- Web dashboard with graph visualization.
- GitHub App / PR comments.
- Background jobs and Postgres persistence in server mode.
- Incremental analysis cache.
- Framework adapters (Next.js routes, NestJS providers) after core validation.

### 5.3 Non-goals (first release)

- Runtime tracing, instrumentation, or execution of repository code.
- Non-JS/TS languages.
- Cross-repository or cross-service contract analysis.
- Automatic code fixes.
- Hosted multi-tenant SaaS.
- Claims of "will break" — the product reports *may be affected*, with confidence.

## 6. Functional requirements

### FR-1 Repository intake
- Accept a local path or (later) a GitHub repository.
- Validate it is a Git work tree.
- Never execute repository scripts, package managers, or Git hooks.
- Respect ignore rules with hard safety caps.

### FR-2 Snapshot
- Record commit SHA, dirty state, analyzer version, and file content hashes.
- Produce an immutable snapshot identifier.
- Fail explicitly on unsupported states (shallow clone missing base, submodules, binary-only).

### FR-3 Static analysis
- Build a file graph from static imports/exports/requires/literal dynamic imports.
- Build a symbol graph from declarations and resolved references using the TypeScript compiler.
- Classify each edge by kind and certainty: confirmed, probable, inferred, unknown.
- Detect test files and test imports.
- Report unsupported syntax/files as gaps, not as success.

### FR-4 Change analysis
- Parse a Git diff between base and head, including renames.
- Map diff hunks to changed symbols and change types (add/delete/modify/signature/export).
- Handle file-level fallback when symbol mapping is impossible.

### FR-5 Impact
- Traverse the reverse dependency graph from changed nodes.
- Report direct and transitive findings with depth and path.
- Never traverse through unknown edges silently; list them as gaps.
- Bound traversal by configurable depth/node limits.

### FR-6 Test intelligence
- Map affected nodes to tests via static imports, conventions, and optional coverage input.
- Rank recommendations by mapping strength and distance.
- List affected nodes with no discovered tests.

### FR-7 Risk
- Compute a 0–100 score from documented factors with explicit weights.
- Emit factor values, normalized inputs, and evidence.
- Support configurable thresholds; default bands: low 0–24, medium 25–49, high 50–74, critical 75–100.

### FR-8 Evidence
- Every finding and recommendation references evidence records.
- Evidence includes file path, span, kind, analyzer version, and certainty.
- Evidence snippets are optional, redacted, and content-hashed.

### FR-9 Reports
- Versioned JSON schema (initial `1.0`).
- Markdown rendering derived only from the report model.
- Deterministic output for identical inputs and analyzer version.

### FR-10 CLI
- Commands: `scan`, `analyze`, `report`, `explain` (later), `init`.
- Formats: `text`, `json`, `md`.
- Exit codes: `0` success, `1` policy threshold exceeded, `2` usage/config error, `3` analysis failure.

### FR-11 API (server mode)
- Asynchronous analysis runs with progress.
- Cursor pagination for findings.
- Problem+JSON errors.
- Bearer authentication; no anonymous access by default.

### FR-12 GitHub (later)
- GitHub App with least-privilege permissions.
- Verify webhook signatures.
- Create/update one PR comment and one check run per run.
- Never write to repository contents.

## 7. Non-functional requirements

| Category | Requirement |
| --- | --- |
| Determinism | Identical snapshot + config + engine version produces byte-identical JSON (excluding AI fields). |
| Performance | 5k-file JS/TS repo: full analysis ≤ 180 s on a 4-core/16 GB developer machine (target, to validate in Phase 3). |
| Memory | Default cap 2 GB; fail with an actionable error rather than OOM. |
| Privacy | No network egress in deterministic mode. AI disabled by default. |
| Security | Untrusted repository is data, never code. No execution, no hooks, no external diff drivers. |
| Portability | Windows, macOS, Linux. Paths normalized to POSIX in reports. |
| Accessibility | Web UI meets WCAG 2.2 AA when built. |
| Observability | Structured JSON logs; run ID correlation; no source content in logs. |
| Reliability | Analysis failures are explicit and resumable; partial results are labeled partial. |

## 8. Report contract (user-visible)

A report must answer, in this order:

1. **Summary** — base/head, files changed, findings by severity, unknowns count.
2. **Changed surface** — files, symbols, change types, exported API changes.
3. **Impact** — direct vs transitive, confidence, depth, path summary.
4. **Tests** — recommended tests and untested affected areas.
5. **Risk** — band + factor breakdown per high-risk finding.
6. **Gaps** — dynamic imports, unresolved modules, unsupported files, truncated traversal.
7. **Evidence** — stable evidence IDs, file/span, relationship kind.

Reports must never contain absolute host paths by default.

## 9. Success metrics

Product metrics (post-MVP, measured only with consent/telemetry off by default):

- ≥ 80% of statically resolvable import edges are `confirmed` on the fixture corpus.
- Zero findings without evidence in release builds.
- Recommended-test precision ≥ 70% on fixture repositories with known test maps (offline benchmark).
- Median analysis time < 60 s for repositories under 2k files.
- CI gate false-positive rate (high/critical findings later reverted as safe) tracked and reduced across releases.

Engineering metrics:

- 100% of report fields covered by schema tests.
- Determinism test passes on every fixture.
- No `any` in public package APIs (lint-enforced); strict TypeScript everywhere.
- Security tests for path escape, ext-diff, and oversized inputs pass in CI.

## 10. Assumptions and constraints

- Users have Git installed and a readable working tree.
- The TypeScript analysis targets TS 6.x semantics until the TS 7.1 API is stable (ADR-002).
- Framework-specific behavior (Next.js routes, decorators/DI) is not inferred in MVP; it is a documented gap and a later adapter.
- Static imports do not prove runtime execution. Reports use "may be affected".
- AI output is non-authoritative and cannot introduce findings.

## 11. Open questions

- License and open-core boundary.
- Whether the CLI ships as a single bundled binary or an npm package first.
- Whether local persistence uses JSON cache only or an embedded SQLite index.
- Exact default risk weights after fixture calibration.
- GitHub App hosting model for self-hosted users.
