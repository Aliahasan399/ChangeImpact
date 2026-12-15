# Technology Stack — ChangeImpact

Status: Phase 0 validation  
Environment inspected: 2026-12-02  
Machine: Windows 11, Node.js 26.5.0, npm 11.17.0, pnpm 11.9.0, Git 2.53.0

Stage 3 Git requirements are governed by ADR-030 §2 (platform-specific floors + ABI validation); the inventory line above is historical (2026-12-02) and does not satisfy the ADR-030 Windows floor.

## 1. Validation method

Versions were read from the npm registry on 2026-12-02. A candidate is adopted only if it has:

1. A current maintained release compatible with Node 24+.
2. A clear role that cannot be met by a smaller existing dependency.
3. Acceptable license (MIT/Apache-2.0/BSD) and security posture.
4. A documented API stable enough for production use.
5. No requirement to execute untrusted repository code.

## 2. Adopted stack

| Layer | Choice | Version (verified) | Why |
| --- | --- | --- | --- |
| Language | TypeScript | **6.0.3** (analysis) | TS 7.0 has no programmatic API; 6.x is required for compiler-based analysis (ADR-002) |
| Runtime | Node.js | 24 LTS+ (dev: 26.5.0) | Native ESM, stable test runner, broad ecosystem |
| Package manager | pnpm | 11.9.0 installed | Content-addressed store, strict workspace deps, fast |
| Monorepo | Turborepo | 2.11.13 | Task graph + caching with minimal config; validated fit |
| Web | Next.js | 16.4.6 | App Router, RSC, mature deployment story |
| UI runtime | React | 19.3.1 | Required by Next 16; stable concurrent features |
| API | Fastify | 5.12.8 | Low overhead, schema-first, plugin isolation, `inject()` testing |
| Validation | Zod | 4.6.7 | Shared runtime schemas + TypeScript inference |
| DB (server) | PostgreSQL | 17+ | Relational integrity, JSONB, mature ops |
| ORM | Prisma | **7.10.1** (`prisma`, `@prisma/client`, `@prisma/adapter-pg`) | Type-safe client, migrations; v8 is RC and not adopted |
| Queue (later) | BullMQ + Redis | 6.7.10 / Redis 7+ | Deferred until asynchronous server runs are needed |
| Styling | Tailwind CSS | 4.3.5 | Utility CSS with CSS-first config; pairs with shadcn/ui |
| Components | shadcn/ui (Radix) | latest compatible | Accessible primitives, copy-in ownership, no runtime lock-in |
| Graph UI | React Flow (`@xyflow/react`) | 13.0.3 | Interactive node/edge exploration with custom rendering |
| CLI | commander | 15.1.0 | Small, mature subcommand/flag handling |
| Ignore rules | ignore | 7.0.17 | `.gitignore` semantics for scanner exclusions |
| Glob matching | picomatch | 4.0.7 | Config exclude patterns without a glob framework |
| Git | simple-git | 4.1.0 | Typed wrapper over the Git CLI; supports hardened invocation (external Git binary constraints: ADR-030 §2) |
| AST/symbols | TypeScript compiler API | 6.0.3 | Only source of truth for TS symbol resolution |
| AST ergonomics | ts-morph | 28.0.0 | Deferred for Phase 1: raw Compiler API plus manifest allowlist host (ADR-021); remains a later ergonomics option |
| Testing | Vitest + coverage-v8 | 5.1.2 | Fast ESM-native runner, workspace support, V8 coverage |
| Logging | pino | 10.4.0 | Structured JSON, low overhead, redaction hooks |
| GitHub | @octokit/rest / auth-app / webhooks | 22.0.1 / 8.3.1 / 14.3.0 | Official client, App auth, signature verification helpers |
| Report schema | JSON Schema + Zod | — | Versioned external contract validated at build time |

Deferred/optional at runtime: React Flow is only in the web app; BullMQ only in worker/server; AI SDK only in the AI package.

## 3. TypeScript 7 decision (critical)

TypeScript 7.0 (released 2026-07-08) is the native Go compiler and is 8–12× faster, but **it ships without a programmatic API**. Microsoft states TypeScript 7.1 will ship a new API; tools that embed the compiler should use TypeScript 6.0 side-by-side via `@typescript/typescript6`. The package `@typescript/typescript6@6.0.2` re-exports the TS 6.0 API.

Decision:

- Pin `typescript@6.0.3` for `analyzer-ts`; `ts-morph`, if introduced later, must use the same compiler line.
- Do not depend on TS 7.0 APIs in the product.
- Track TS 7.1; add an adapter behind the existing `Analyzer` interface when its API is stable, with fixture parity tests before switching.
- Optionally use TS 7's `tsc` for building this repository later; it is a build tool, not an analysis dependency.

Consequences:

- Slower parsing than the native compiler, acceptable for the initial scale.
- `ts-morph` 28 is built against TS ~6.0.2, so the pairing is internally consistent.
- TypeScript 6 defaults differ from older versions (`strict`, `module: esnext`, `rootDir: ./`, `types: []`); tsconfigs must be explicit.

## 4. Why not the alternatives

| Candidate | Verdict | Reason |
| --- | --- | --- |
| TS 7 native compiler | Wait | No stable API until 7.1; embedding now would block the engine |
| tree-sitter / web-tree-sitter | Complementary only | Fast syntax parsing but no type/symbol resolution; insufficient for confirmed edges |
| `@typescript-eslint/parser` | No | Produces ESTree, not a type checker; adds ESLint coupling |
| madge 8 | No (reference only) | Graph generation without symbol-level resolution; useful for cross-checking |
| dependency-cruiser 18 | No (optional adapter) | Strong rule engine, but duplicates our graph and adds config surface |
| graphology 0.26 | No initially | BFS/DFS and adjacency are small; avoid a dependency until algorithms demand it |
| isomorphic-git 1.44 | No | Pure JS is portable but slower and diverges from Git behavior; hardened CLI is safer and faster |
| Prisma 8 RC | No | Pre-release; v7.10 is stable and supported |
| Drizzle ORM | Alternative | Lighter, SQL-first; Prisma chosen for migration tooling and typed relations; revisit if Prisma adapter friction appears |
| Redis/BullMQ now | Defer | CLI must be dependency-free; add when server async runs land |
| GraphQL | No | REST fits resource-oriented reports; adds schema/query complexity |
| tRPC | No | API is consumed by CLI/GitHub, not only the Next.js app |
| Next.js API routes | No | Engine/API must run independently of the web app |
| LLM SDK per vendor | No | One OpenAI-compatible HTTP adapter; no lock-in, easy local models |
| Vector database | No | RAG over source is not required; evidence retrieval is structured |
| Electron desktop app | No | CLI + local web is simpler and auditable |

## 5. Dependency policy

- Runtime dependencies are pinned exactly; dev dependencies use caret within a major.
- A new dependency requires: role, alternative considered, license, maintenance signal, bundle/install size, and security review.
- No dependency may run install scripts in CI.
- No dependency may phone home in deterministic mode.
- Prefer Node built-ins (`node:fs`, `node:path`, `node:crypto`, `node:test` not needed because Vitest).
- Workspace protocol (`workspace:*`) for internal packages; no relative imports across packages.

## 6. Repository/tooling configuration

```
package.json      "packageManager": "pnpm@11.9.0", "engines": { "node": ">=24" }
pnpm-workspace.yaml  apps/*, packages/*, integrations/*
turbo.json        build, lint, typecheck, test, test:integration pipelines
tsconfig.base.json strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes,
                   module: nodenext, moduleResolution: nodenext, target: es2023
eslint            flat config, typescript-eslint, import boundary rules
prettier          formatting only (no logic)
```

Note: TypeScript 6 requires `ignoreDeprecations` only for legacy flags; new code uses modern module resolution. The exact tsconfig is finalized in Phase 1 with a spike.

## 7. Candidate runtime matrix

| Component | Dev (this machine) | CI | Production (self-hosted) |
| --- | --- | --- | --- |
| Node | 26.5.0 | 24 LTS + 26 | 24 LTS |
| pnpm | 11.9.0 | 11.9.0 (corepack or npm i -g) | build only |
| PostgreSQL | Docker 17 | service container | 17+ |
| Redis | Docker 7+ (later) | service container | 7+ |
| Git | 2.53.0 installed (below ADR-030 Windows floor — upgrade required before Gate C) | per ADR-030 §29 matrix: Ubuntu {2.50.0, current stable}, Windows {2.55.0, current stable} (Gate C) | Windows ≥2.55.0 / Linux ≥2.50.0 per ADR-030 §2 |
| OS | Windows 11 | Ubuntu 24.04 + Windows | Linux containers |

Windows-specific risks: path separators, case-insensitive FS, symlink/junction semantics, `realpath` differences. CI must run the engine tests on Windows and Linux.

## 8. Prisma 7 specifics

Prisma ORM 7 uses:

- `prisma-client` generator (ESM-first, explicit output path)
- `prisma7.config.ts` (Prisma 7.10+; the CLI also accepts `prisma.config.ts`)
- Driver adapters: `@prisma/adapter-pg` + `pg`
- No Rust query engine in the client path

Pin the CLI to `prisma@7.10.1` rather than following the `@prev` tag used by the Prisma quickstart, because the registry `latest` is currently Prisma 8 RC. CLI and client majors must match.

Implications:

- API/worker packages are ESM (`"type": "module"`).
- Prisma Client is generated into `generated/prisma` and imported from there.
- Database URL is read by the config file; runtime uses the adapter.
- Migrations are SQL files reviewed in PRs; no `db push` in production.

## 9. Environment prerequisites (verified)

| Tool | Status |
| --- | --- |
| Node.js 26.5.0 | present |
| npm 11.17.0 | present |
| pnpm 11.9.0 | present |
| Git 2.53.0 | present (2026-12-02 inventory); below the ADR-030 §2 Windows floor (≥2.55.0) for Stage 3 |
| corepack | **not present** — install pnpm explicitly in CI |
| Docker | not verified on this machine — required for server mode, not for MVP |
| PostgreSQL/Redis | not verified — server-mode prerequisites |

Missing for MVP: none. Missing for later phases: Docker/PostgreSQL/Redis (optional), GitHub App credentials, AI provider key.

## 10. License posture

All adopted core dependencies are MIT/Apache-2.0/BSD-compatible. Verify at implementation time with a license audit; do not add GPL/AGPL runtime dependencies without an explicit legal decision.

## 11. Open stack questions

- Single-binary CLI packaging (Node SEA / pkg alternatives) vs npm package.
- Local cache: JSON only vs embedded SQLite for large repositories.
- Whether to expose a plugin API for language adapters in v1 or keep it internal.
- TS 7.1 migration timing and API shape.

## Phase 6 addendum — implemented stack (ADR-033)

| Concern | Choice (pinned) |
| --- | --- |
| HTTP API | Fastify 5.12.9 (`apps/api`), loopback default, Problem+JSON |
| Web app | Next.js 16.5.1 App Router, React 19.3.1 (`apps/web`) |
| Styling/icons | Tailwind CSS 4.3.5 + PostCSS, shadcn-style primitives, Lucide 1.91.0 |
| Graph UI | `@xyflow/react` 13.1.0 + server-rendered textual alternative |
| Shared contracts | `@changeimpact/core/api` (Zod, pure subpath) |
| Server store | `@changeimpact/server-store` (file-backed, atomic writes, locks) |
| E2E/a11y/perf gates | Playwright 1.66.0, `@axe-core/playwright` 4.14.1, Lighthouse 13.8.0 (CI `e2e` job, ubuntu) |

Deferred unchanged: PostgreSQL/Prisma/Redis/BullMQ, Docker, multi-tenancy,
GitHub App/webhooks (Phases 7–8).
