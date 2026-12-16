# Self-hosting ChangeImpact (server mode)

ChangeImpact server mode runs as three long-lived services plus one one-shot
migration task:

| Service | Image target | Purpose |
| --- | --- | --- |
| `api` | `api` | Fastify HTTP API (runs, reports, query API, AI consent routes, webhook intake) |
| `worker` | `worker` | BullMQ workers: `analysis`, `github`, 60 s scanner/reconciler, daily retention job |
| `web` | `web` | Next.js dashboard |
| `migrate` | `migrate` | One-shot `prisma migrate deploy` (never auto-migrates from the services) |
| `postgres` | `postgres:17-alpine` | Durable metadata (runs, reports metadata, audit events, outbox, inbox) |
| `redis` | `redis:7-alpine` | Queue transport only (PostgreSQL stays authoritative) |

Report artifacts live on the shared `artifacts` volume mounted at `/data` in
both `api` and `worker`. Nothing in the database/Redis holds raw source code.

## Quick start (Compose)

Prerequisites: Docker Engine 24+ with Compose v2.

```sh
cp .env.example .env        # set POSTGRES_PASSWORD (and any optional values)
docker compose build
docker compose up -d postgres redis migrate   # migrate runs once and exits
docker compose up -d api worker web
docker compose ps            # api/worker/web/postgres/redis healthy
```

Mint the first admin API token against PostgreSQL (the raw token is printed
once; only a SHA-256 hash is stored):

```sh
docker compose run --rm --no-deps --entrypoint sh api -c \
  'node apps/cli/dist/index.js server token create --scopes admin,repo:read,analysis:run,report:read --label bootstrap --database-url "$DATABASE_URL"'
```

Health and observability:

- API liveness `http://127.0.0.1:3100/health` — process only, never DB/Redis.
- API readiness `http://127.0.0.1:3100/ready` — PostgreSQL connectivity, every
  expected migration applied, cursor/meta present, artifact directory writable.
  Redis is deliberately NOT required: the transactional outbox keeps accepting
  work during a Redis outage (watch `changeimpact_outbox_unpublished`).
- Worker `:9090/healthz` and `:9090/readyz` (DB + Redis + artifacts), internal
  network only, not published.
- Metrics `http://127.0.0.1:3100/metrics` and worker `:9090/metrics` (Prometheus
  text; low-cardinality labels only). Set `CHANGEIMPACT_METRICS_TOKEN` to require
  `Authorization: Bearer <token>` when the port is reachable by others.

Expose the dashboard at `http://127.0.0.1:3000` and log in with a token.

By default only `127.0.0.1:3100` and `127.0.0.1:3000` are published. To serve
other hosts, front them with a TLS-terminating reverse proxy; do not expose
bearer tokens over plain HTTP.

## Environment variables

Everything is read from Compose interpolation of `.env` (never baked into the
images). Required: `POSTGRES_PASSWORD`. Optional: `POSTGRES_USER`,
`POSTGRES_DB`, `CHANGEIMPACT_METRICS_TOKEN`, `CHANGEIMPACT_CORS_ORIGINS`.
See `.env.example`.

Server-side feature switches:

- `CHANGEIMPACT_STORAGE=postgres` (set by Compose) selects the PostgreSQL store;
  file mode remains the standalone/local default.
- `CHANGEIMPACT_SERVER_DATA_DIR=/data` — artifact root (report JSON files are
  content-verified by SHA-256 against `artifact_records` on read).
- `CHANGEIMPACT_REDIS_URL` — Redis URL (`redis://redis:6379` inside Compose).
- `CHANGEIMPACT_RETENTION_DRY_RUN=1` on the worker — daily retention job only
  reports counts instead of deleting.
- `CHANGEIMPACT_LOG_LEVEL` — pino level (default `info`; logs redact secrets,
  tokens, signatures, cookies, connection strings and path keys recursively).

## GitHub profile

```sh
# .env: set CHANGEIMPACT_GITHUB_* and CHANGEIMPACT_MIRROR_ROOT=/srv/changeimpact/mirrors
docker compose --profile github up -d worker-github
```

The GitHub-enabled worker needs the same mirror parent directory at the SAME
absolute path it was registered with (registered repository `canonicalPath`s
are absolute). The Compose profile bind-mounts `CHANGEIMPACT_MIRROR_ROOT`
read-only to that identical container path. Never enable the profile without
the mirror mount: runs would fail with repository-not-found errors.

GitHub is optional: the core `worker` still runs analysis jobs and the
scanner/reconciler without GitHub configuration.

## AI explanations

Disabled by default. Consent is server-side, per repository, granted through
the admin API; provider identity and API keys come only from server env. See
`docs/decisions/ARCHITECTURE_DECISIONS.md` (ADR-033). There is no external
telemetry sink and no AI call unless explicitly enabled and consented.

## Upgrades, migrations and rollback

1. Take a backup first (see below).
2. Pull the new image tags and `docker compose build`.
3. `docker compose up -d migrate` — applies pending Prisma migrations
   (`migrate deploy` only; services never apply migrations). The API/worker
   readiness probes refuse an unmigrated database.
4. `docker compose up -d api worker web`.

Migrations are forward-only (Prisma has no automatic down migrations).
Rollback hierarchy:

- **Application rollback** while the schema is still compatible: run the
  previous image tag.
- **Authoritative rollback**: stop `api` and `worker`, restore the database
  dump and artifact snapshot taken before the upgrade, then start the previous
  image tag.

## Backup and restore

Consistent backup (run while `api` and `worker` are stopped, or at least
quiesced — see P8-9 procedures):

```sh
docker compose stop api worker
docker compose exec -T postgres pg_dump -U changeimpact -Fc changeimpact > changeimpact.dump
docker run --rm -v changeimpact_artifacts:/data -v "$PWD":/backup alpine \
  tar czf /backup/artifacts.tgz -C /data .
docker compose start api worker
```

Restore (into a NEW database first, verify, then switch):

```sh
docker compose stop api worker
docker compose exec -T postgres createdb -U changeimpact changeimpact_restore
docker compose exec -T postgres pg_restore -U changeimpact -d changeimpact_restore --no-owner < changeimpact.dump
docker run --rm -v changeimpact_artifacts:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/artifacts.tgz -C /data'
# point POSTGRES_DB at the restored database (or rename via ALTER DATABASE) and start services
```

The full backup/restore runbook (manifest, hash verification, drills) is
delivered under `docs/BACKUP_RESTORE.md` in P8-9.

## Security notes

- Images run as the non-root `node` user; only the API and web ports are
  published, bound to loopback; PostgreSQL and Redis are on an internal network.
- Secrets are supplied at runtime via `.env`/Compose interpolation; `.env` is
  git-ignored. The migrate image contains the Prisma CLI and is never the image
  used for serving the API.
- Token revocation, scope enforcement, single-workspace isolation, webhook HMAC
  verification before parsing, and AI consent are enforced server-side.
- The API keeps its default fail-closed storage check: `CHANGEIMPACT_STORAGE=postgres`
  requires `DATABASE_URL`, and an unknown storage value refuses to start.
