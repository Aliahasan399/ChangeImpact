# Phase 6 server & dashboard guide

Local Fastify API + Next.js dashboard over validated ChangeImpact reports
(ADR-033). Everything runs on loopback by default. No database, queue, or
multi-tenancy in Phase 6 — state lives in a file-backed store managed by
`@changeimpact/server-store`, shared by the CLI (`changeimpact server ...`)
and the API.

## Quick start

```bash
pnpm install
pnpm build

# Workspace + token bootstrap (token shown once; --scopes required, no default)
pnpm exec changeimpact server token create --scopes repo:read,analysis:run,report:read,ai:invoke,admin

# API (default http://127.0.0.1:3100) and dashboard (http://127.0.0.1:3000)
pnpm --filter @changeimpact/api start
pnpm --filter @changeimpact/web start
```

Sign in at `http://127.0.0.1:3000/login` with the token. The web server
validates it server-to-server against `GET /v1/auth/me`, then holds it only
in its own memory behind an opaque HttpOnly session cookie (restart =
re-login). Register a repository with an admin token:

```bash
curl -X POST http://127.0.0.1:3100/v1/repositories \
  -H "Authorization: Bearer <admin-token>" -H 'Content-Type: application/json' \
  -d '{"path":"/absolute/path/to/repo"}'
```

Then start analyses from the dashboard Runs page or the API. Runs execute
with bounded concurrency; progress streams over SSE; findings, evidence,
reports (JSON/Markdown/HTML), and a bounded evidence graph are queryable.

## Authentication, scopes, isolation

- Bearer tokens: `ci_<tokenId>.<secret>`, SHA-256 hash at rest, shown once.
  Manage with `changeimpact server token create|list|revoke`.
- Scopes (no defaults): `repo:read`, `analysis:run`, `report:read`,
  `ai:invoke`, `admin`. `admin` is required for repository registration and
  AI-consent grant/revoke; it is not a wildcard for other endpoints.
- Single workspace: every resource is workspace-scoped; cross-workspace ids
  return 404. Repository ids in responses never include filesystem paths
  (display name is a sanitized basename; `gitRepositoryId` is the one-way
  config digest).
- Errors are Problem+JSON with fixed details — no stack traces, absolute
  paths, secrets, or raw tokens in responses, logs, or browser storage.
  Corrupt auth storage fails closed as 500, not 401.

## HTTP API summary

| Endpoint | Scope | Notes |
| --- | --- | --- |
| `GET /health`, `GET /ready` | — | Liveness/readiness (no auth) |
| `GET /v1/auth/me` | any valid token | tokenId, workspaceId, scopes, expiry |
| `POST /v1/repositories` | `admin` | Canonical-path dedupe within workspace |
| `GET /v1/repositories` | `repo:read` | No filesystem paths in responses |
| `POST /v1/analyses` | `analysis:run` | 202 + run; `Idempotency-Key` replay → 200 + header |
| `GET /v1/analyses`, `GET /v1/analyses/:runId` | `report:read` | HMAC cursor pagination |
| `POST /v1/analyses/:runId/cancel` | `analysis:run` | Queued-only; running → 409 |
| `GET /v1/analyses/:runId/events` | `report:read` | SSE: replay, heartbeat, `events-expired` |
| `GET /v1/analyses/:runId/findings` | `report:read` | band/classification/certainty/confidence filters |
| `GET /v1/analyses/:runId/findings/:findingId` | `report:read` | Evidence path, risk factors, gaps, coverage |
| `GET /v1/analyses/:runId/report?format=json\|md\|html` | `report:read` | Deterministic renderings |
| `GET /v1/analyses/:runId/graph?rootId=&depth=` | `report:read` | Bounded BFS projection (defaults 200/400, max 500/1000) |
| `GET /v1/ai/consent?repositoryId=` | `report:read` | Booleans + policyVersion only (R-J) |
| `POST /v1/ai/consent` / `DELETE /v1/ai/consent` | `admin` | Grant (`{repositoryId, retentionAcknowledged:true}`) / revoke |
| `POST /v1/analyses/:runId/explanations` | `ai:invoke` | `{findingId, confirm:true}`; server-env provider only |

All request/response contracts live in `@changeimpact/core/api` and are
reused by the API, the web server components/proxy, and tests.

## Server AI (optional, off by default)

Server-side explanations reuse `@changeimpact/ai` with a dedicated consent
store under `<server-data-dir>/ai`. Provider identity, budget, and keys come
only from server-process env; browsers can never supply them. Consent status
returns only `{configured, present, valid, revoked, policyVersion}` — no
provider/endpoint/model disclosure.

```bash
CHANGEIMPACT_AI_ENABLED=1
CHANGEIMPACT_AI_WORKSPACE_POLICY=allow
CHANGEIMPACT_AI_PROVIDER_KIND=local        # or remote
CHANGEIMPACT_AI_BASE_URL=http://127.0.0.1:11434
CHANGEIMPACT_AI_MODEL=<model>
CHANGEIMPACT_AI_API_KEY=<key>              # remote only; memory-only
```

Status codes: feature-off → `403 ai_disabled`; incomplete provider env →
`503 ai_not_configured`; missing/invalid consent → `403
ai_consent_required`; provider failure → `502` with a fixed detail (no
provider URLs, keys, prompts, or bodies in responses/logs). Explanations are
citation-validated artifacts kept separate from deterministic reports.

## Dashboard

Next.js App Router (`apps/web`) is presentation-only: server components
fetch through the session, a thin `/api/*` proxy forwards to the Fastify API
with CSRF header + loopback same-origin checks on mutations and streamed
SSE. Pages: login, runs (start-analysis form with per-submission
Idempotency-Key), run summary with live SSE progress, findings list/detail,
evidence graph (React Flow canvas + full textual alternative), and Settings
(connection/session + AI consent).

## Configuration

| Env | Default | Meaning |
| --- | --- | --- |
| `CHANGEIMPACT_SERVER_DATA_DIR` | platform data dir | Server store root (must not live inside a registered repo) |
| `CHANGEIMPACT_SERVER_HOST` / `_PORT` | `127.0.0.1` / `3100` | API bind (loopback default) |
| `CHANGEIMPACT_SERVER_MAX_CONCURRENT_ANALYSES` | `1` (1–4) | Analysis concurrency |
| `CHANGEIMPACT_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Browser origin allowlist |
| `CHANGEIMPACT_API_URL` (web) | `http://127.0.0.1:3100` | API base for the Next server |
| `CHANGEIMPACT_TRUST_PROXY` (web) | unset | `1` allows `x-forwarded-proto` for Secure cookies behind a trusted proxy |

Restart recovery: runs left `queued`/`running` by a crash are marked
`failed/interrupted` at startup. SSE logs are retained on the run record
(bounded) with `events-expired` when a client is too far behind.

## Gates

```bash
pnpm build && pnpm typecheck && pnpm lint && pnpm test && pnpm test:integration
pnpm --filter @changeimpact/web test:e2e   # Playwright + axe + Lighthouse (CI job: e2e)
```

Playwright installs Chromium (`playwright install --with-deps chromium` on
Linux); the e2e suite
seeds a disposable store + fixture repo, drives login → runs → findings →
detail → graph → settings, asserts unauthenticated API/web rejection, runs
axe (no serious/critical violations) on core pages, and gates Lighthouse
accessibility ≥ 95 on the login page.
