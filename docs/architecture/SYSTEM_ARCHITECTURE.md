# System Architecture — ChangeImpact

Status: Phase 0 baseline  
Related: [ANALYSIS_ENGINE.md](ANALYSIS_ENGINE.md), [DATA_MODEL.md](DATA_MODEL.md), [SECURITY.md](SECURITY.md), [TECH_STACK.md](TECH_STACK.md)

## 1. Architectural goals

1. **One engine, many surfaces.** CLI, API, worker, and GitHub integration call the same deterministic engine library.
2. **Evidence is a first-class output**, not a debugging afterthought.
3. **Local-first.** The CLI path must work with no server, database, queue, or network.
4. **Server mode is additive.** Postgres, Redis, and HTTP are introduced only when a surface needs them.
5. **Untrusted input boundary.** Repository content is parsed, never executed.
6. **Deterministic core.** AI is an optional downstream layer and never changes engine findings.

## 2. System context

```mermaid
flowchart LR
    Dev[Developer] --> CLI[CLI]
    Dev --> Web[Web dashboard]
    Reviewer[Reviewer] --> GH[GitHub PR]
    CI[CI pipeline] --> CLI
    GH --> GHA[GitHub App]
    CLI --> Engine[Analysis engine]
    GHA --> API[Fastify API]
    Web --> API
    API --> Engine
    API --> Jobs[Job queue]
    Jobs --> Worker[Worker]
    Worker --> Engine
    Engine --> Repo[(Local repository)]
    Engine --> Reports[(Report artifacts)]
    API --> DB[(PostgreSQL)]
    Jobs --> Redis[(Redis)]
    Engine -. optional, consent .-> AI[AI provider]
```

Trust boundaries:

- **Repository boundary** (untrusted data): file content, paths, Git metadata, diffs, configuration.
- **Local process boundary**: the CLI runs with the user's privileges; the engine must self-limit.
- **Server boundary**: API authentication, tenant isolation, job authorization.
- **AI boundary**: explicit consent, redaction, evidence-only payloads.

## 3. Logical architecture

```mermaid
flowchart TB
    subgraph Surfaces
        CLI[apps/cli]
        API[apps/api]
        WEB[apps/web]
        GHAPP[integrations/github]
        WORKER[apps/worker]
    end

    subgraph Application
        ENGINE[packages/engine]
        REPORT[packages/report]
        AI[packages/ai]
    end

    subgraph Domain
        CORE[packages/core]
    end

    subgraph Adapters
        RI[packages/repo-intel]
        TS[packages/analyzer-ts]
        GIT[packages/git-intel]
    end

    CLI --> ENGINE
    API --> ENGINE
    WORKER --> ENGINE
    GHAPP --> API
    WEB --> API
    ENGINE --> CORE
    ENGINE --> RI
    ENGINE --> TS
    ENGINE --> GIT
    ENGINE --> REPORT
    ENGINE -. optional .-> AI
    API --> REPORT
    CLI --> REPORT
```

### Dependency rule

`core` depends on nothing internal and performs no filesystem, process, or network operations. Adapters (`repo-intel`, `analyzer-ts`, `git-intel`) depend on `core` and own all I/O. `engine` depends on `core` and adapter interfaces (not concrete adapters at the domain level). Surfaces depend on `engine`/`report`. `ai` depends on `core`/`report` types only. No package imports from `apps/*`.

## 4. Package responsibilities

| Package | Responsibility | Must not |
| --- | --- | --- |
| `@changeimpact/core` | Domain types, branded IDs, evidence model, confidence taxonomy, graph interfaces, pure algorithms (path selection, traversal), config schema, errors, deterministic utilities | Read files, spawn processes, call network |
| `@changeimpact/repo-intel` | Safe file discovery, canonical root/path checks, ignore rules, caps, language classification, test-file classification, scan manifest | Parse TypeScript, resolve modules, build symbol graphs |
| `@changeimpact/analyzer-ts` | Consume a scan manifest; tsconfig/project loading, AST parsing, import/export extraction, symbol extraction, module resolution, graph construction for JS/TS | Enumerate the filesystem independently, bypass repo-intel caps, persist to DB, render UI, call AI |
| `@changeimpact/git-intel` | Snapshot metadata, hardened Git invocation, diff parsing, rename detection, commit-to-commit patch retrieval over retained spans (ADR-030); Stage 5 worktree capture | Execute repo code, mutate the working tree |
| `@changeimpact/engine` | Pipeline orchestration, changed-symbol mapping, reverse traversal, test mapping, risk, report assembly | Contain CLI/HTTP concerns |
| `@changeimpact/report` | Versioned JSON schema, validators, Markdown/HTML renderers, deterministic serialization | Introduce findings not present in the model |
| `@changeimpact/ai` | Provider abstraction, consent checks, redaction, prompt construction, response validation | Discover dependencies or alter scores |
| `@changeimpact/testing` | Fixture repo builders, golden report helpers, temp-git harness | Ship in production runtime |

## 5. Analysis pipeline (data flow)

```mermaid
sequenceDiagram
    participant S as Surface (CLI/API)
    participant E as Engine
    participant G as git-intel
    participant P as repo-intel
    participant A as analyzer-ts
    participant R as report
    S->>E: analyze(request)
    E->>G: resolve snapshot (repo, base, head)
    G-->>E: Snapshot + ChangeSet
    E->>P: scan snapshot (path safety, ignore, caps)
    P-->>E: ScanManifest + scan gaps
    E->>A: load projects + analyze manifest
    A-->>E: FileGraph + SymbolGraph + TestMap + Gaps
    E->>E: map changes to symbols
    E->>E: reverse impact traversal
    E->>E: test recommendations
    E->>E: risk assessments
    E->>R: build report model
    R-->>E: validated Report
    E-->>S: Report + progress events
```

Stages are independently testable and produce serializable intermediate artifacts. The engine may run stages in-process (CLI) or in a worker (server). Stage outputs are cached by content hash in later phases.

**Phase 1 executes only** `S → E → P → A → R` for graph facts: no Git snapshot, diff, impact traversal, tests, or risk. In Phase 1 the `E` composition is hosted by the CLI (`runScan()`, ADR-020); `@changeimpact/engine` is introduced in Phase 2. Git intelligence begins in Phase 2; impact in Phase 3; risk in Phase 4.

## 6. Module boundaries and interfaces

Initial internal contracts (TypeScript types, no implementation in Phase 0):

```ts
interface RepositorySource {
  root: string;                 // canonical absolute path
  kind: "local" | "github";
}

interface SnapshotRequest {
  repository: RepositorySource;
  baseRef?: string;             // validated ref or OID
  headRef?: string;             // validated ref, OID, or "WORKING_TREE"
  comparison?: "merge-base" | "direct";  // default: merge-base
  includeUntracked?: boolean;   // default: false
  gitConfig?: GitConfigInput;   // validated by core GitConfigSchema
}

interface ScanManifest {
  root: string;                 // canonical absolute path
  files: ScannedFile[];         // path, language, hash, size, isTest
  gaps: AnalysisGap[];          // skipped/oversized/binary/unsupported
  scannerVersion: string;
}

interface RepositoryScanner {
  scan(source: RepositorySource): Promise<ScanManifest>;
}

interface TypeScriptAnalyzer {
  analyze(manifest: ScanManifest): Promise<AnalysisArtifacts>;
}

interface AnalysisArtifacts {
  files: FileNode[];
  symbols: SymbolNode[];
  edges: DependencyEdge[];
  tests: TestCaseNode[];
  gaps: AnalysisGap[];
}

interface ImpactStrategy {
  analyze(changes: ChangeSet, artifacts: AnalysisArtifacts): ImpactResult;
}

interface RiskModel {
  assess(finding: ImpactFinding, ctx: RiskContext): RiskAssessment;
}
```

Rules:

- Adapters return plain data, never class instances with behavior, so results can be serialized and diffed.
- All IDs are deterministic and stable for the same snapshot.
- Every artifact carries `analyzerVersion` and `confidence`.
- Phase 2 refines these conceptual contracts in `ANALYSIS_ENGINE.md` §7 and ADR-023–ADR-030; where a refined contract differs, the ADRs govern. Phase 1 contracts and `graph-summary@1.0` are unchanged.

## 7. API architecture

Base path: `/v1`. Fastify 5, JSON only, Problem+JSON errors.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/v1/repositories` | Register a local path or GitHub repository |
| GET | `/v1/repositories` | List repositories |
| POST | `/v1/analyses` | Start an analysis run (202 + runId) |
| GET | `/v1/analyses/:runId` | Status, progress, summary |
| GET | `/v1/analyses/:runId/events` | SSE progress stream |
| GET | `/v1/analyses/:runId/findings` | Paginated findings (`cursor`, `band`, `classification`, `certainty`, `minConfidence`; `severity`/`kind` accepted as aliases — ADR-033 R-C/R-H) |
| GET | `/v1/analyses/:runId/findings/:findingId` | Finding + evidence path |
| GET | `/v1/analyses/:runId/graph` | Bounded graph projection (`depth`, `rootId`) |
| GET | `/v1/analyses/:runId/report` | `format=json\|md\|html`, content negotiation |
| POST | `/v1/analyses/:runId/explanations` | Consent-gated AI explanation |
| GET | `/v1/analyses/:runId/evidence/:evidenceId` | Evidence detail |
| GET | `/health`, `/ready` | Liveness/readiness |

API conventions:

- **Auth**: `Authorization: Bearer <token>` in server mode. Tokens are scoped per workspace. GitHub App uses installation tokens internally.
- **Idempotency**: `Idempotency-Key` required for `POST /analyses`; replay returns the original run.
- **Pagination**: cursor-based, stable ordering by `(riskScore desc, findingId)`.
- **Errors**: `application/problem+json` with `type`, `title`, `status`, `detail`, `instance`, `code`.
- **Limits**: request body ≤ 1 MB; analysis paths must be pre-registered; no arbitrary filesystem paths from unauthenticated callers.
- **Progress**: SSE events `stage`, `progress`, `done`, `error` (Phase 6 emits no live `finding`/`gap` events — ADR-033 R-A/R-E). Durable state is Postgres in the Phase 8 target; Phase 6 uses the local file-backed adapter behind the same interfaces (ADR-033 §1).

## 8. Background job architecture

Introduced when server mode needs asynchronous runs and GitHub events.

- **Queue**: BullMQ 6 + Redis 7+.
- **Jobs**: `analysis.run`, `github.pr`, `ai.explain`, `retention.cleanup`.
- **Job ID**: analysis run ID (idempotent enqueue).
- **Retries**: 3 with exponential backoff for transient failures; no retry for validation errors.
- **Timeouts**: per-stage and per-job; cancellation token checked between files.
- **Concurrency**: CPU-bound parse jobs limited to `min(4, cores-1)`; separate queue for I/O-bound GitHub jobs.
- **Dead letter**: failed jobs retained with error code; surfaced in API.

Local CLI does not use Redis/BullMQ; it runs stages inline in-process. (Correction, ADR-033 R-A: as of Phase 5 the engine exposes no progress callback or AbortSignal; Phase 6 P6-2 adds an additive stage callback for API/SSE progress and keeps cancellation queued-only.)

## 9. Persistence architecture

- **Server mode**: PostgreSQL 17+, Prisma ORM 7.10 with `@prisma/adapter-pg`.
- **Local mode**: no database. Reports are JSON/Markdown files; an optional content-addressed cache lives in `.changeimpact/cache/`.
- **Artifacts**: reports may be stored on disk or object storage later. The database stores metadata and hashes, not source blobs.
- **Immutability**: snapshots and runs are append-only; deleting a repository cascades per retention policy (see DATA_MODEL).

## 10. Web architecture

- Next.js 16 App Router, React 19, server components for data-heavy pages.
- Tailwind CSS 4 + shadcn/ui (Radix primitives) for accessible components.
- React Flow (`@xyflow/react` 13) for the dependency graph; graph projection is computed server-side and bounded.
- No client-side repository access; all data comes through the API with auth.
- Pages: run list, run summary, findings table, finding detail with evidence path, graph explorer, settings.
- The UI never computes impact; it renders report data.

## 11. Deployment topologies

### 11.1 Local CLI (MVP)

```
developer machine
├─ changeimpact CLI
├─ Git
└─ optional .changeimpact/cache
```

No network. No services. Single process.

### 11.2 Self-hosted server

```
docker compose
├─ api (Fastify)
├─ worker (BullMQ)
├─ web (Next.js)
├─ postgres
└─ redis
```

Repository access is a mounted, read-only volume or a local path registered by an admin. GitHub App credentials via secrets.

### 11.3 Managed (later)

Same services, multi-tenant isolation, per-workspace encryption, object storage for reports, and a queue per tenant. Not designed in Phase 0 beyond keeping tenant IDs in the data model.

## 12. Testing architecture

| Layer | Tool | Scope |
| --- | --- | --- |
| Unit | Vitest | Pure functions, graph algorithms, diff parser, risk model |
| Contract | Vitest + Zod | Report schema, API request/response schemas |
| Integration | Vitest + temp Git repos | Engine end-to-end on generated fixtures |
| Determinism | Vitest golden files | Same snapshot ⇒ byte-identical report JSON |
| Security | Vitest | Path escape, symlink, ext-diff/textconv, oversized files |
| Performance | Vitest bench / custom harness | Fixture scaling curves (later gate) |
| E2E | Playwright (Phase 6) | Dashboard flows |
| API | Fastify `inject()` | Auth, pagination, errors |

Fixtures are generated in temp directories at test time; only small source fixtures are committed. Each fixture has an expected report hash and evidence assertions.

## 13. Observability

- `pino` structured logs with `runId`, `stage`, `durationMs`, `errorCode`.
- Never log source snippets, tokens, or absolute paths at info level.
- Metrics (server mode): run duration by stage, findings by severity, queue depth, failure rate.
- Traces: optional OpenTelemetry in Phase 8; correlation via `runId`.

## 14. Architecture risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| TS 7.0 lacks compiler API | Engine cannot use latest compiler | Pin TS 6.0.x; migrate when TS 7.1 API stabilizes (ADR-002) |
| Symbol graph memory on large repos | OOM / slow runs | Caps, streaming file reads, per-project programs, worker threads later |
| False confidence in static edges | User trust | Certainty taxonomy, gaps section, no runtime claims |
| Framework magic (DI, route conventions) | Missing dependencies | Explicit unsupported-by-default stance; adapters later |
| Git config execution | RCE during analysis | `--no-ext-diff`, `--no-textconv`, disabled hooks, sanitized env |
| AI leakage | Source exposure | Off by default, consent, redaction, payload allowlist |

## 15. First implementation milestone

**Phase 1 is repository intelligence only.** In scope:

- safe file discovery and caps (`repo-intel`)
- JavaScript/TypeScript project loading (`analyzer-ts`)
- import/export extraction
- symbol extraction
- dependency graph construction
- deterministic JSON output
- golden and security tests

Explicitly **out of scope** in Phase 1: Git diff/snapshot intelligence, impact traversal, test recommendations, risk scoring, AI, database, HTTP API, Redis/BullMQ, and dashboard implementation. Test files may be classified as metadata, but no test-to-code mapping is built.

Acceptance criteria are in [DEVELOPMENT_ROADMAP.md](../DEVELOPMENT_ROADMAP.md).

## Phase 6 addendum — API, store, dashboard (ADR-033)

- **`apps/api`** (Fastify 5): standalone HTTP service. Calls only public
  engine APIs (`runChangeAnalysis`, `buildAnalysisReports`); never invokes
  Git directly and never duplicates engine logic. Bounded-concurrency
  analysis service with stage events, idempotent run creation, SSE with
  replay/heartbeat/slow-client close, and startup recovery.
- **`@changeimpact/server-store`**: shared file-backed storage for CLI and
  API — atomic temp+rename/link writes, lock with stale-steal + heartbeat,
  corrupt-data fail-closed, HMAC cursors, retained SSE logs on run records,
  hashed tokens (read-through cache). Transitional persistence with a
  PostgreSQL swap path reserved for Phase 8.
- **`@changeimpact/core/api`**: pure Zod contracts shared by server, web,
  and tests (no node:crypto; HMAC lives in `apps/api`).
- **`apps/web`** (Next.js 16): presentation only. Server components fetch
  validated data; a thin Node route-handler proxy forwards to the API with
  the session bearer + CSRF checks and streams SSE. Browser auth is an
  opaque sid cookie → in-memory server session (token never in JS storage).
  AI explanations are server-side only (`apps/api` + `@changeimpact/ai`,
  consent store under the server data dir; identity from server env).
- **Query model**: findings ordered by (riskScore desc nulls-last, id asc);
  finding detail joins coverage/gaps/recommendations; graph is a bounded
  finding/evidence BFS projection with namespaced ids (not the full
  dependency graph, which reports do not carry).
