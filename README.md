# ChangeImpact

> Understand the blast radius of every code change.

ChangeImpact is a local-first, evidence-based change impact analysis tool for JavaScript and TypeScript repositories. It combines deterministic static analysis with optional, consent-gated AI explanations to answer three questions about a change:

1. **What can this change affect?** — direct and transitive dependents, derived from a real import/symbol graph.
2. **What should be re-tested?** — ranked test recommendations with traceable reasons.
3. **How risky is it?** — an explainable score built from visible factors, never a black box.

## Status

**Phase 0 — Research and architecture: complete.**  
**Phase 1 — Repository intelligence: implemented as a local CLI, with deterministic graph-summary JSON.**  
**Phase 2 — Git intelligence: implemented.** Hardened Git execution (ADR-030 floors/ABI), snapshots and ADR-025 identity, span-retaining diff/patch pipeline, working-tree capture with consistency retries, virtual scanning of snapshot blobs, deterministic changed-symbol mapping, strict `change-report@1.0`, and the `changes` CLI (`changeimpact changes <path> --base <ref> [--head <ref>|--worktree] --format json|text`) with Fixture Repo C golden coverage.**\
**Phase 3 — Dependency and impact engine: implemented.** Deterministic reverse impact traversal, strict `impact-report@1.0`, and the `analyze` CLI (`changeimpact analyze <path> --base <ref> [--head <ref>|--worktree] --format json|text`), with Fixture Repo D golden coverage and tracked benchmarks (`docs/PERFORMANCE.md`: 1k files in ~8s local).**\
**Phase 4 — Test intelligence and risk: implemented.** Evidence-based test discovery (framework detection), Tier 1/2/4 mapping, optional Istanbul/V8 coverage ingestion (`--coverage`, runtime-observed), provisional per-finding risk (`risk-model/0.1`, ADR-031), deterministic Markdown reports (`analyze --format md`), and risk gating (`--fail-on`, exit 1) — with Fixture Repo E ground truth/goldens.**\
**Phase 5 — Consent-gated AI explanations: implemented.** `@changeimpact/ai` (ADR-032): OpenAI-compatible remote/local providers with SSRF-safe pinned transport, four-gate recorded consent (`ai consent`/`ai revoke`, stored outside the repo), allowlisted single-finding payloads with redaction and byte caps, citation-validated `ai-explanation@1.0` artifacts, deterministic fallback, and `changeimpact explain --run <report.json> --finding <id> [--dry-run|--allow-ai|--fallback]` — AI explains findings, it never changes them. See [docs/ai-explanations.md](docs/ai-explanations.md).  
**Phase 6 — Local API + web dashboard: implemented.** Fastify API (`apps/api`) and Next.js dashboard (`apps/web`, ADR-033) over validated reports: token auth with scopes, repository registration, idempotent analysis runs with live SSE progress, findings/evidence/graph query API, HTML/Markdown/JSON reports, and server-side AI consent + explanations (disabled by default). File-backed transitional store (`@changeimpact/server-store`); no database/queue/multi-tenancy (Phase 8). See [docs/phase6-server-guide.md](docs/phase6-server-guide.md) and the [Phase 6 implementation report](docs/PHASE6_IMPLEMENTATION_REPORT.md).  
**Phase 7 — CLI polish + GitHub App integration: implemented (ADR-034).** P7-1 CLI production polish is implemented: strict JSON / statically-parsed TypeScript config discovery, `changeimpact init`, `--include/--exclude` with scope gaps, `--changed-only` output projection, fail-closed `--fail-on`, `--no-network` offline guard, and a pinned GitHub Actions CI-gate example. See [docs/cli-configuration.md](docs/cli-configuration.md). P7-2 adds the `@changeimpact/github` package (App JWT, narrowed installation tokens, bounded REST client), the signed webhook endpoint with a durable inbox, and mirror bindings — see [docs/github-app.md](docs/github-app.md). P7-3 adds PR analysis orchestration: a bounded in-process dispatcher resolves the registered mirror, verifies exact base/head OIDs, runs the deterministic engine through the Phase 6 run lifecycle (semantic idempotency), and creates the in-progress Check Run with stale-head protection. P7-4 adds publication: one marker-updated PR comment (Markdown-escaped, bounded) and Check Run completion with evidence-backed annotations in ≤50-per-request batches. Fixture Repo F and final closure landed in P7-5; see [docs/PHASE7_IMPLEMENTATION_REPORT.md](docs/PHASE7_IMPLEMENTATION_REPORT.md). No live App is registered by this repository's test suite.

**Phase 8 — Production hardening and v1.0.0: complete (ADR-035).** PostgreSQL 17 + Prisma 7 persistence and file-store migration, Redis/BullMQ transactional-outbox workers with leases/fencing/cancellation/retry/dead-letter, Pino redaction + Prometheus metrics + readiness + retention, multi-stage non-root Docker/Compose self-hosting (PR #56/#57), MIT-licensed npm CLI closure with clean-room installs on Ubuntu/Windows/Intel macOS and a measured single-binary evaluation (npm remains primary; PR #58), SHA-pinned Actions + production license audit + deterministic offline CycloneDX 1.6 SBOM + checksums + OIDC provenance/trusted-publishing-gated release workflow (PR #59), verified backup/restore with migration rollback drill and runbook (PR #60), and a 50 RPS mixed-read load gate (CI p50 3.68 ms / p95 5.02 ms / p99 7.94 ms, 0 errors, target p95 < 300 ms; PR #61). Tag `v1.0.0` (original build run `49985528305`, 2026-12-17) produced the GitHub Release with 14 verified assets (ten CLI closure tarballs, CycloneDX 1.6 SBOM, license report, package manifest, `SHA256SUMS`) and GitHub artifact provenance attestations. All ten `@changeimpact/*` packages are published at `1.0.0` with `latest=1.0.0`, verified registry tarball hashes, and verified npm SLSA/Sigstore provenance via the manual existing-release publication run [`50502228941`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941) (PR #68 fixed npm malware-scanning visibility polling). See [release verification](docs/RELEASE_VERIFICATION_V1.0.0.md), [docs/PHASE8_IMPLEMENTATION_REPORT.md](docs/PHASE8_IMPLEMENTATION_REPORT.md), [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md), [docs/PACKAGING.md](docs/PACKAGING.md), [docs/CLEAN_INSTALL.md](docs/CLEAN_INSTALL.md), [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md), and [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## Install (v1.0.0)

Requires Node.js 24+, npm 11+, and (for `changes`/`analyze`) Git 2.50+ on Linux or 2.55+ on Windows.

```sh
npm install --global @changeimpact/cli@1.0.0
changeimpact --version   # 1.0.0
changeimpact scan . --format json --out graph.json --no-network
```

For a complete self-contained walkthrough on a two-commit sample repository,
see the [practical demonstration](docs/DEMO.md). The published npm closure is
`@changeimpact/cli`, `core`, `repo-intel`, `analyzer-ts`, `git-intel`, `report`,
`engine`, `ai`, `server-store`, and `postgres-store`; see
[release verification](docs/RELEASE_VERIFICATION_V1.0.0.md) for package links,
SHA-256 hashes, and provenance evidence. Server-mode packages stay private.

To verify the original release tarballs clean-room without using npm
publication (requires pnpm 11.9 + Node 24): `pnpm install --frozen-lockfile &&
pnpm build && node scripts/release/pack-cli.mjs release-artifacts/release &&
node scripts/release/verify-cli-packages.mjs release-artifacts/release &&
node scripts/release/smoke-install-cli.mjs release-artifacts/release` (full
per-OS steps and the macOS Git-analysis limitation:
[docs/CLEAN_INSTALL.md](docs/CLEAN_INSTALL.md)).
Self-hosting server mode: `cp .env.example .env`, set `POSTGRES_PASSWORD`,
then `docker compose build && docker compose up -d postgres redis && docker
compose run --rm migrate && docker compose up -d api worker web` (details:
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)).

## Architecture and engineering approach

ChangeImpact separates a deterministic analysis core from its surfaces:

- **Repository intelligence:** safe file discovery, ignore rules, hard resource
  caps, and TypeScript/JavaScript symbol and import graph construction. Output
  is deterministic `graph-summary@1.0` JSON with explicit gaps.
- **Git intelligence and impact graph:** snapshot blobs, span-retaining diffs,
  changed-symbol mapping (`change-report@1.0`), and reverse-dependency traversal
  over file and symbol edges to direct/transitive dependents
  (`impact-report@1.1`). Git refs are validated; use full commit OIDs, `HEAD`,
  or plain branch/tag names rather than `HEAD~1`.
- **Risk and evidence:** every finding carries confirmed/inferred certainty,
  confidence, and evidence spans/edge IDs. Provisional `risk-model/0.1` scores
  expose factors and weights (`changeSeverity`, `fanIn`, `transitiveReach`,
  `testGap`, `publicSurface`, `historicalChurn`) instead of a black box.
- **Test intelligence and coverage:** framework/test discovery, static mapping,
  optional Istanbul/V8 coverage ingestion (`--coverage`), test recommendations,
  and explicit `testGaps` when tests or coverage are absent.
- **Optional consent-based AI explanations:** `@changeimpact/ai` adds
  citation-validated explanations over verified findings only, with recorded
  four-gate consent, redaction/payload caps, SSRF-safe transport, and a
  deterministic fallback. AI never changes engine findings.
- **Surfaces:** local `changeimpact` CLI, Fastify API (`apps/api`), Next.js
  dashboard (`apps/web`), BullMQ worker (`apps/worker`), and GitHub App PR
  reporting (`integrations/github`) share the same engine. Repository content
  is parsed, never executed.

Core design documents: [system architecture](docs/architecture/SYSTEM_ARCHITECTURE.md),
[analysis engine](docs/architecture/ANALYSIS_ENGINE.md),
[data model](docs/architecture/DATA_MODEL.md),
[security](docs/architecture/SECURITY.md), and
[ADR log](docs/decisions/ARCHITECTURE_DECISIONS.md).

## Testing, supply chain, and limitations

CI (`.github/workflows/ci.yml`) runs build, typecheck, lint, unit/integration
tests, coverage, a Playwright + axe + Lighthouse e2e job, a 50 RPS load gate,
and clean-room install smoke on Ubuntu, Windows, and Intel macOS with Node 24.
Releases use SHA-pinned GitHub Actions, OIDC trusted publishing, GitHub artifact
attestations, npm SLSA/Sigstore provenance, CycloneDX 1.6 SBOM, and SHA-256
checksums. Do not treat a small manual smoke test as exhaustive production
testing.

Known boundaries: JavaScript/TypeScript only; no runtime tracing or dynamic
instrumentation; non-literal dynamic imports, framework DI, and nested
`tsconfig` project references are reported as gaps or unsupported; Git-backed
`changes`/`analyze` are unsupported on macOS in v1.0.0 (ADR-030 ABI gate);
risk scores are provisional explainability aids, not failure probabilities;
server mode has no multi-tenancy. See
[docs/RELEASE_VERIFICATION_V1.0.0.md](docs/RELEASE_VERIFICATION_V1.0.0.md) and
the [demo](docs/DEMO.md) for observed evidence and limitations.

## Phase 1 usage

Prerequisites: Node.js 24+ and pnpm 11.9 (Git is not required for Phase 1 scanning).

```bash
pnpm install
pnpm build
pnpm test
pnpm test:integration

# human-readable summary
pnpm scan fixtures/basic

# deterministic JSON
pnpm scan fixtures/basic --format json --out report.json

# configurable hard limits
pnpm scan fixtures/basic --max-files 5000 --max-directories 2000 --max-entries 50000 --max-file-bytes 1048576
```

Exit codes: `0` success, `2` usage/repository error, `3` analysis or hard-limit failure.

The report is `graph-summary@1.0`: files, supported symbols, file/symbol edges, explicit gaps, and counts. The same input and analyzer version produce byte-identical JSON.

### Phase 1 support

- JavaScript/TypeScript: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`.
- Static ES imports/exports, re-exports, type-only imports, literal `require(...)`, literal `import(...)`.
- TypeScript root-`tsconfig` module resolution and `paths` aliases, including workspace package imports.
- Deterministic IDs, SHA-256 content hashes, POSIX-relative paths.
- Explicit gaps for unsupported files, binaries, oversized files, dynamic specifiers, unresolved internal modules, parse errors, and skipped symlinks/junctions.

### Known Phase 1 limitations

- Static relationships do not prove runtime behavior. No finding says code "will" execute.
- Non-literal dynamic imports/requires are gaps, not resolved edges.
- Framework conventions (Next.js routes, NestJS DI, decorators) are not modeled.
- Phase 1 applies the root `tsconfig` to all files; nested per-package configs and solution-style project references are not loaded separately (ADR-022).
- Symlinks, junctions, and reparse points are skipped rather than followed.
- Pure declaration of `exported`/`defaultExport` is syntactic; barrel alias semantics may differ from a runtime bundler.
- In Phase 1, no Git history was read and no diff, impact, test, or risk stage existed (Phases 2–4 add them).
- `maxFiles` and `maxTotalBytes` are hard failures; per-file skips are gaps.
- Phase 1 enforces file/directory/size/depth/edge/symbol budgets but does not yet enforce a wall-clock parse timeout.
- Branch coverage is 77.5%, below the 80% cross-phase target; OS-level fault injection and some error branches remain untested.
- The analyzer uses the TypeScript 6 Compiler API because TypeScript 7.0 has no programmatic API (ADR-002), with a manifest allowlist host (ADR-021).
- The CLI is the Phase 1 composition root; `@changeimpact/engine` is introduced in Phase 2 (ADR-020).

### Security boundary

Scanning does not execute repository code, install packages, run tests, invoke Git, or make network requests. It reads files under the canonical root only, skips symlinks/junctions, enforces caps, and never serializes source content or absolute host paths into the report.

### Phase 1 verification (2026-12-02)

- Windows local: build, typecheck, lint, 50 passing tests + 3 skipped (7 files), 6 focused integration tests, and coverage (86.3% statements / 86.8% lines; 77.5% branches) pass. Skips are two POSIX-only tests and a Windows-privilege-dependent symlink case; they run in the CI matrix.
- A synthetic 25,000-file tree exits with `E_LIMIT_EXCEEDED` (exit code 3) instead of OOM.
- `.github/workflows/ci.yml` runs install, build, typecheck, lint, unit/integration tests, and coverage on Ubuntu and Windows, including POSIX-only backslash filename, case-sensitive tsconfig key, and symlinked-ignore-file tests.

## Phase 6 usage (API + dashboard)

```bash
pnpm install
pnpm build

# 1. Create a scoped token (shown once; scopes are required, no default)
pnpm exec changeimpact server token create --scopes repo:read,analysis:run,report:read,ai:invoke,admin

# 2. Start the API (loopback by default) and the dashboard
pnpm --filter @changeimpact/api start          # http://127.0.0.1:3100
pnpm --filter @changeimpact/web start           # http://127.0.0.1:3000
```

Sign in to the dashboard with the token (it is held only in web-server memory behind an HttpOnly cookie), register a repository via the API, and start analyses from the Runs page. Optional server AI stays off until the operator sets `CHANGEIMPACT_AI_ENABLED=1` plus workspace/provider env and a user grants consent in Settings. Full guide: [docs/phase6-server-guide.md](docs/phase6-server-guide.md).

## Core principles

- **Evidence before explanation.** Every finding cites deterministic evidence (file, span, analyzer, relationship kind).
- **Deterministic analysis first.** The engine never asks an LLM to discover dependencies.
- **Confirmed vs inferred is explicit.** Static/compiler-confirmed relationships are never presented as runtime proof.
- **Local-first by default.** Analysis runs on the user's machine. No source code leaves it unless the user explicitly enables an AI feature.
- **Explainable risk.** Every score exposes its factors, weights, and inputs.
- **Modular engine.** The analysis engine is a library consumed by the CLI, API, worker, and GitHub integration — not coupled to the web UI.

## Documentation

| Document | Purpose |
| --- | --- |
| [docs/RELEASE_VERIFICATION_V1.0.0.md](docs/RELEASE_VERIFICATION_V1.0.0.md) | Published npm packages, hashes, Sigstore/GitHub provenance, workflow runs, clean-install and CLI sample evidence |
| [docs/DEMO.md](docs/DEMO.md) | Self-contained two-commit practical demonstration using `@changeimpact/cli@1.0.0` |
| [docs/product/PRODUCT_REQUIREMENTS.md](docs/product/PRODUCT_REQUIREMENTS.md) | Problem, users, scope, requirements, success metrics |
| [docs/architecture/SYSTEM_ARCHITECTURE.md](docs/architecture/SYSTEM_ARCHITECTURE.md) | System, component, data-flow, API, deployment architecture |
| [docs/architecture/ANALYSIS_ENGINE.md](docs/architecture/ANALYSIS_ENGINE.md) | Parsing, graphing, diff, impact, tests, risk, evidence |
| [docs/architecture/DATA_MODEL.md](docs/architecture/DATA_MODEL.md) | Entities, relationships, invariants, persistence |
| [docs/architecture/SECURITY.md](docs/architecture/SECURITY.md) | Threat model, controls, privacy, AI boundaries |
| [docs/ai-explanations.md](docs/ai-explanations.md) | Phase 5 AI consent, providers, payloads, errors, limitations |
| [docs/cli-configuration.md](docs/cli-configuration.md) | Phase 7 CLI config: discovery, precedence, static TS parsing, init, include/exclude, changed-only, fail-on, no-network, Actions example |
| [docs/github-app.md](docs/github-app.md) | Phase 7 GitHub App: permissions, env, mirror + binding setup, webhook flow, troubleshooting |
| [docs/phase6-server-guide.md](docs/phase6-server-guide.md) | Phase 6 API + dashboard operation: tokens, scopes, endpoints, SSE, AI env, e2e gates |
| [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) | Phase 8 self-hosting: Compose quickstart, GitHub profile, AI, upgrade/rollback, security notes |
| [docs/PACKAGING.md](docs/PACKAGING.md) | Phase 8 npm CLI closure, clean-room verification, release/supply-chain workflow, visibility polling, provenance distinction |
| [docs/CLEAN_INSTALL.md](docs/CLEAN_INSTALL.md) | Phase 8 clean installation on Windows/macOS/Linux, troubleshooting, clean-room source verification |
| [docs/BACKUP_RESTORE.md](docs/BACKUP_RESTORE.md) | Phase 8 backup/restore/rollback runbook, encryption, Compose recipes, restore drill checklist |
| [docs/PHASE8_IMPLEMENTATION_REPORT.md](docs/PHASE8_IMPLEMENTATION_REPORT.md) | Phase 8 implementation, verification evidence, gates, limitations, final v1 assessment |
| [docs/PHASE8_EXECUTION_LEDGER.md](docs/PHASE8_EXECUTION_LEDGER.md) | Live Phase 8 milestone/branch/PR/CI/evidence ledger |
| [docs/PHASE6_IMPLEMENTATION_REPORT.md](docs/PHASE6_IMPLEMENTATION_REPORT.md) | Phase 6 milestone report: PRs, architecture, security review, evidence, residuals |
| [docs/architecture/TECH_STACK.md](docs/architecture/TECH_STACK.md) | Validated stack, versions, alternatives, deferrals |
| [docs/COMPETITOR_RESEARCH.md](docs/COMPETITOR_RESEARCH.md) | CodeScene, Nx, Graphite, CodeQL, adjacent tools |
| [docs/DEVELOPMENT_ROADMAP.md](docs/DEVELOPMENT_ROADMAP.md) | Phases 0–8 with acceptance criteria and tests |
| [docs/decisions/ARCHITECTURE_DECISIONS.md](docs/decisions/ARCHITECTURE_DECISIONS.md) | ADR log for irreversible or high-impact choices |

## Planned repository layout

```
changeimpact/
├─ apps/
│  ├─ api/          Fastify HTTP API (server mode)
│  ├─ cli/          `changeimpact` command
│  ├─ web/          Next.js dashboard
│  └─ worker/       BullMQ background worker
├─ packages/
│  ├─ core/         Domain types, evidence, confidence, graph interfaces, pure algorithms
│  ├─ repo-intel/   Safe file discovery, ignore rules, caps, scan manifest
│  ├─ analyzer-ts/  TypeScript/JavaScript project loading, symbols, dependency graph
│  ├─ git-intel/    Git snapshot and diff intelligence
│  ├─ engine/       Analysis orchestration and traversal
│  ├─ report/       JSON/Markdown/HTML report generation
│  ├─ ai/           Optional, evidence-only explanation layer
│  ├─ server-store/ Shared file-backed API/CLI storage (Phase 6)
│  └─ testing/      Fixture builders and golden-test helpers
├─ integrations/
│  └─ github/       GitHub App webhook + PR reporting
├─ fixtures/        Small realistic repositories for tests
└─ docs/
```

## Non-goals for the first release

- Runtime tracing or dynamic instrumentation.
- Languages other than JavaScript/TypeScript.
- Cross-repository/cross-service contract analysis.
- Autonomous code modification.
- Hosting customer source code by default.

## License

MIT — see [LICENSE](LICENSE). The v1.0.0 release decision (ADR-035 A21) applies
MIT to the published CLI closure and root repository, superseding ADR-013's
deferred license item for v1 artifacts.
