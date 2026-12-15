# Phase 6 implementation report — local API + web dashboard (ADR-033)

## Scope delivered

Phase 6 adds a local, loopback-first HTTP API and Next.js dashboard over
ChangeImpact's validated reports, with token auth, live SSE progress,
bounded query/graph projections, and server-side consent-gated AI
explanations. Explicitly excluded (unchanged): Phase 7 (GitHub App,
webhooks, PR automation) and Phase 8 (PostgreSQL/Prisma/Redis/BullMQ,
multi-tenancy, Docker, publishing). Persistence is the transitional
file-backed store with a documented Phase-8 swap path.

## Milestones and merges

| Milestone | PR | Merge | Contents |
| --- | --- | --- | --- |
| P6-0 design | #35 | `efb2a73` | ADR-033 + R-A…R-L amendments |
| P6-1 API foundation | #36 | `91aa26f` | Fastify API, `core/api` contracts, token auth/scopes, repository registration, `server-store`, token CLI |
| P6-2 lifecycle | #37 | `462b502` | Engine `onStage` + shared `buildAnalysisReports`, run lifecycle, idempotency, SSE, recovery |
| P6-3 query API | #38 | `507ae66` | Runs/findings/detail/evidence queries, JSON/MD/HTML reports, bounded graph projection |
| P6-4 web foundation | #39 | `777c670` | Next.js app, HttpOnly sid session + thin proxy, runs dashboard, start-analysis form |
| P6-5 findings/graph UI | #40 | `f727d5a` | Findings filters/detail, evidence path, React Flow explorer + textual alternative |
| P6-6 SSE/Settings/AI | #41 | `0e4bd54` | Live progress in web, Settings page, server AI consent + explanations endpoints |
| P6-7 e2e/a11y/perf/docs | #42 | `709bb19` | Playwright + axe + Lighthouse CI job, docs, final security review |

Every milestone followed the same governance: fresh branch from verified
`origin/main`, implementation, focused/full gates, independent
fresh-context review (all CRITICAL/HIGH fixed; rounds confirmed zero
remaining), normal push, single PR, exact-SHA CI (4-leg Git matrix ×
push/PR = 8 check-runs; P6-7 adds the `e2e` job), merge-commit merge on
green, ancestry + post-merge CI verification.

## Architecture outcomes

- **Boundaries preserved.** `core` stays pure (+ pure `./api` subpath);
  `server-store` is shared CLI/API storage (atomic writes, heartbeat lock,
  fail-closed corruption, HMAC cursors, retained SSE logs, restart
  recovery → `failed/interrupted`); `apps/api` calls only public engine
  APIs (no Git directly, no duplicated engine logic — CLI and API share
  `buildAnalysisReports`, golden-pinned); `apps/web` is presentation-only
  over validated contracts; `ai` remains consent-aware explanations only.
- **Determinism preserved.** Engine outputs unchanged (goldens pin parity
  after the additive `onStage` hook); reports carry no timestamps, random
  ids, host paths, or source content; AI artifacts stay separate from
  report hashes; the engine remains network-free.
- **Browser auth (R-I).** Opaque sid cookie → in-memory server session;
  login validates server-to-server via `/v1/auth/me`. The thin proxy
  enforces loopback same-origin + `x-changeimpact-request` on mutations,
  confines paths to `/v1/*`, caps streamed bodies before buffering, and
  streams SSE with abort propagation. Hard navigation at login/logout
  avoids stale prefetched authenticated/unauthenticated RSC payloads.
- **Server AI (R-J).** Consent store under the server data dir; identity,
  budget, and keys only from server env (per-request resolution), off by
  default; status returns booleans + policyVersion only; explanations
  require `ai:invoke` + recorded consent + `confirm:true`; provider
  errors map to fixed problem details (no secrets/URLs/payloads).

## Verification evidence

- **Unit/integration:** full monorepo suites (engine goldens, storage,
  API inject + real-Git lifecycle, web components incl. origin/session,
  SSE, consent lifecycle grant→explain→revoke, provider no-leak mapping)
  green in CI on the 4-leg matrix (Ubuntu/Windows × pinned/current Git,
  Node 24) at every merge.
- **E2E (P6-7):** Playwright against the real built API + production web
  server over a seeded store/fixture repo — unauthenticated web/API
  rejection, login→runs→summary→findings→detail→graph flow, Settings,
  and a real UI-started analysis completing via SSE. Local run:
  **7/7 passed in ~1.5 min** (see `docs/PERFORMANCE.md`).
- **Accessibility:** axe serious/critical = 0 on summary, findings,
  detail, graph, and settings pages (e2e); Lighthouse accessibility
  **≥ 95** on `/login` gated in the `e2e` CI job.
- **Final security review:** whole-phase fresh-context review of the
  Phase 6 surface (auth, session/proxy, SSE, storage, AI boundary)
  completed in P6-7; findings fixed or documented below.

## Notable defects found and fixed during Phase 6

- API: corrupt auth storage → 500 (not 401); bogus-token floods charge the
  IP bucket; validation precedence pinned 404 → 400/406 → 409; canonical
  cursors bound to run + filters; idempotent replay semantics.
- Web/proxy: path confinement to `/v1/*` (traversal rejected), streamed
  1 MiB body cap (no unbounded buffering), loopback origin pinning,
  `Host`-header-aware origin match (Next rewrites `request.url` host),
  globalThis session singleton (module-instance duplication split the
  store), hard auth-boundary navigation (stale prefetches), SSE terminal
  refresh gated on coded events + poll-refresh across the
  emit-before-transition invariant, skeleton contrast ≥ WCAG AA.
- AI: status endpoint reshaped to R-J after review caught an
  identity/record disclosure; codes aligned (403 `ai_disabled`,
  503 `ai_not_configured`); confirm gate added; audit emitted only after
  artifact validation.

## Accepted residuals (documented, non-blocking)

- Forged-report edge cases are bounded by schema caps (graph labels,
  factor counts, free-text path forms) rather than eliminated.
- Hardlink-less filesystem init falls back to a best-effort publish race.
- Mid-flight AI provider requests are not aborted by revocation (consent
  is checked before the call; provider timeouts bound duration).
- `corruptRunCount` is page-local; bare-path graph roots prefer the
  target node over the evidence file node (pinned priority).
- Corrupt AI consent store: fail-closed; recovery is API-side revoke
  (browser reset UX deferred).
- Idempotency crash window: a crash between run-record and index writes
  can duplicate a run on same-key retry before restart (adoption heals it
  at startup; duplicate analysis only, no data risk).
- Audit gaps: denied/failed AI attempts and `auth.failure` lines carry no
  correlation handle (token id / IP) beyond fixed fields; SSE persistence
  stalls fail the run rather than degrade (documented R-A behaviour).
- Web sessions are process-memory only (restart = re-login, per R-I);
  `next start` must stay single-process for the session map (documented).
- Lighthouse ≥95 is gated on `/login`; authenticated pages are covered by
  the axe serious/critical gate (ADR-033 "core pages" criterion partially
  met). Logout failure surfaces an inline error instead of navigating
  (HttpOnly cookie cannot be cleared from JS; session may persist).
- Loopback alias acceptance: `localhost` and `127.0.0.1` origins on the
  served port are treated as equivalent (same loopback host:port; pinned
  by tests) — not a cross-origin hole, but wider than exact-Host matching.
- Check-runs per PR are 10 from P6-7 (4-leg Git matrix ×2 + `e2e` ×2).

## How to run

See [docs/phase6-server-guide.md](phase6-server-guide.md). Quick start:
`pnpm install && pnpm build`, create a scoped token with
`changeimpact server token create --scopes …`, start `apps/api` and
`apps/web`, sign in at `http://127.0.0.1:3000`.
