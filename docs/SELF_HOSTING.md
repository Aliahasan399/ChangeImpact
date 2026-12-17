# Self-hosting ChangeImpact (server mode)

ChangeImpact server mode runs as three long-lived services plus one one-shot
migration task:

| Service | Image target | Purpose |
| --- | --- | --- |
| `api` | `api` | Fastify HTTP API (runs, reports, query API, AI consent routes, webhook intake) |
| `worker` | `worker` | BullMQ workers: `analysis` queue, 60 s scanner/reconciler, daily retention job, scheduler queue (never the GitHub queue unless GitHub env is configured) |
| `worker-github` | `worker` | Profile `github` only: consumes the `github` delivery/publish queue (egress to api.github.com) |
| `web` | `web` | Next.js dashboard |
| `migrate` | `migrate` | One-shot `prisma migrate deploy` (never auto-migrates from the services) |
| `postgres` | `postgres:17-alpine` | Durable metadata (runs, reports metadata, audit events, outbox, inbox) |
| `redis` | `redis:7-alpine` | Queue transport only (PostgreSQL stays authoritative) |

Report artifacts live on the shared `artifacts` volume mounted at `/data` in
both `api` and `worker`. Nothing in the database/Redis holds raw source code.
Images are multi-stage, run as the non-root `node` user, drop capabilities and
set `no-new-privileges`; `api` and `worker` also run with a read-only root
filesystem (only `/data` and `/tmp` are writable). The base image is pinned to
`node:24.22-bookworm-slim`.

## Quick start (Compose)

Prerequisites: Docker Engine 24+ with Compose v2.

```sh
cp .env.example .env        # set POSTGRES_PASSWORD (URL-safe; no @ : / # ? %)
docker compose build
docker compose up -d postgres redis
# wait until both report healthy
docker compose run --rm migrate              # applies pending migrations, then exits
docker compose up -d api worker web
docker compose ps            # api/worker/web/postgres/redis healthy
```

`POSTGRES_PASSWORD` is mandatory: Compose refuses to render the stack while it
is empty or unset.

Mint the first admin API token against PostgreSQL (the raw token is printed
once; only its SHA-256 hash is stored; add `ai:invoke` to `--scopes` only if
you enable AI):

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
other hosts, front them with a TLS-terminating reverse proxy (set
`CHANGEIMPACT_TRUST_PROXY=1` for the web container's login route) and update
`CHANGEIMPACT_CORS_ORIGINS`; never expose bearer tokens over plain HTTP.

## Environment variables

Everything is read from `.env` through Compose interpolation; nothing is baked
into the images. Required: `POSTGRES_PASSWORD` (URL-safe characters only — it
is part of the internal `DATABASE_URL`). Optional: `POSTGRES_USER`,
`POSTGRES_DB`, `CHANGEIMPACT_VERSION` (image tag suffix, default `local`),
`CHANGEIMPACT_METRICS_TOKEN`, `CHANGEIMPACT_CORS_ORIGINS`,
`CHANGEIMPACT_TRUST_PROXY`, `CHANGEIMPACT_LOG_LEVEL` (default `info`).

Worker tuning: `CHANGEIMPACT_RETENTION_DRY_RUN=1` makes the daily retention job
report counts without deleting; `CHANGEIMPACT_WORKER_ANALYSIS_CONCURRENCY`
(default 1) and `CHANGEIMPACT_WORKER_GITHUB_CONCURRENCY` (default 2) bound
queue concurrency.

Server-side feature switches:

- `CHANGEIMPACT_STORAGE=postgres` (set by Compose) selects the PostgreSQL store;
  file mode remains the standalone/local default.
- `CHANGEIMPACT_SERVER_DATA_DIR=/data` — artifact root (report JSON files are
  content-verified by SHA-256 against `artifact_records` on read).
- `CHANGEIMPACT_REDIS_URL` — Redis URL (`redis://redis:6379` inside Compose).
- Logs are Pino JSON lines; secrets, tokens, signatures, cookies, connection
  strings and path-bearing keys are redacted recursively.

## GitHub profile

```sh
# In .env: set the GitHub values and CHANGEIMPACT_MIRROR_ROOT=/srv/changeimpact/mirrors
docker compose build
docker compose --profile github up -d
```

Both the `api` service (which registers `/v1/github/webhook`) and the added
`worker-github` service read `CHANGEIMPACT_GITHUB_WEBHOOK_SECRET`,
`CHANGEIMPACT_GITHUB_APP_ID`, `CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY`,
`CHANGEIMPACT_GITHUB_FAIL_ON` and `CHANGEIMPACT_PUBLIC_BASE_URL` from `.env`.
Only the inline `CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY` value is wired; the
`*_PRIVATE_KEY_PATH` variant and a key file mount are not passed by Compose.

`worker-github` joins both the internal network (PostgreSQL/Redis) and the
edge network (egress to `api.github.com`). It needs the mirror parent directory
at the SAME absolute path it was registered with (registered repository
`canonicalPath`s are absolute): Compose bind-mounts `CHANGEIMPACT_MIRROR_ROOT`
read-only host==container, and refuses to start the service (`create_host_path:
false`) when the host path does not exist. Never enable the profile without the
mirror mount: runs would fail with repository-not-found errors.

GitHub is optional: the core `worker` still runs analysis jobs and the
scanner/reconciler without GitHub configuration.

## AI explanations

Disabled by default (`CHANGEIMPACT_AI_ENABLED` defaults to `0`, workspace
policy defaults to `deny`). Enabling requires setting on the `api` service (via
`.env`): `CHANGEIMPACT_AI_ENABLED=1`, `CHANGEIMPACT_AI_WORKSPACE_POLICY=allow`,
`CHANGEIMPACT_AI_PROVIDER_KIND=remote|local`, `CHANGEIMPACT_AI_BASE_URL`,
`CHANGEIMPACT_AI_MODEL` and `CHANGEIMPACT_AI_API_KEY` (remote providers). The
provider identity comes only from server env; consent stays per repository and
is granted through the admin API. Tokens calling AI routes need `ai:invoke`.
There is no external telemetry sink and no AI call unless explicitly enabled
and consented.

## Upgrades, migrations and rollback

Images are tagged `changeimpact-{api,worker,web,migrate}:${CHANGEIMPACT_VERSION}`
(default `local`). Set `CHANGEIMPACT_VERSION` to a release version when
building so earlier tags stay available for rollback.

1. Take a backup first (see below).
2. Check out the new release, set `CHANGEIMPACT_VERSION`, `docker compose build`.
3. `docker compose run --rm migrate` — applies pending Prisma migrations
   (`migrate deploy` only; services never apply migrations). The API/worker
   readiness probes refuse an unmigrated database.
4. `docker compose up -d api worker web` (and `--profile github` when used).

Migrations are forward-only (Prisma has no automatic down migrations).
Rollback hierarchy:

- **Application rollback** while the schema is still compatible: set
  `CHANGEIMPACT_VERSION` to the previous tag and `docker compose up -d`
  (add `--profile github` when the GitHub profile is enabled, so
  `worker-github` is rolled back too), or `git checkout <previous release>`
  and rebuild.
- **Authoritative rollback**: stop the writers, restore the database dump and
  artifact snapshot taken before the upgrade, then start the previous image tag.

## Backup and restore

Consistent backup (stop the writers first). Core stack:

```sh
docker compose stop api worker
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > changeimpact.dump
docker run --rm -v changeimpact_artifacts:/data -v "$PWD":/backup alpine \
  tar czf /backup/artifacts.tgz -C /data .
docker compose start api worker
```

With the GitHub profile enabled, include `worker-github` and the profile flag
(`stop` fails if `worker-github` has no container in a core-only stack):

```sh
docker compose --profile github stop api worker worker-github
# ... same pg_dump + artifacts tar as above ...
docker compose --profile github start api worker worker-github
```

Restore (into a NEW database and NEW artifact volume first, verify, then
switch; never extract over the live artifacts volume). Core stack:

```sh
docker compose stop api worker
docker compose exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" "${POSTGRES_DB}_restore"'
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "${POSTGRES_DB}_restore" --no-owner' < changeimpact.dump
docker volume create changeimpact_artifacts_restore
docker run --rm -v changeimpact_artifacts_restore:/data -v "$PWD":/backup alpine:3.22 \
  sh -c 'tar xzf /backup/artifacts.tgz -C /data'
# verify the restored database and volume before switching:
# - set POSTGRES_DB to the restored database name in .env, and
# - use a Compose override that points the `artifacts` volume at the new
#   external volume name (changeimpact_artifacts_restore)
# then start services with `docker compose up -d api worker web`.
# Keep the old database and volume untouched until the restored stack is verified.
```

With the GitHub profile, use `docker compose --profile github stop api worker worker-github`
before the restore and `docker compose --profile github up -d api worker worker-github`
after switching. The volume names assume the default Compose project name
`changeimpact`.

The verified path (manifest + SHA-256 checks, NEW-database restore, encryption
and switch procedure) is the [BACKUP_RESTORE.md](BACKUP_RESTORE.md) runbook
with the `changeimpact server backup|restore` CLI commands. The manual
container commands above remain an unverified fallback for operators without
host PostgreSQL client tools; they still require a new database and new
artifact volume/directory rather than overwriting live data.

## Security notes

- Images run as the non-root `node` user with dropped capabilities,
  `no-new-privileges`, read-only root filesystems for `api`/`worker` (writable
  `/data` volume and `/tmp` only); only the API and web ports are published,
  bound to loopback; PostgreSQL and Redis are on an internal network.
- Secrets are supplied at runtime via `.env`/Compose interpolation; `.env` is
  git-ignored. The migrate image contains the Prisma CLI and is never the image
  used for serving the API.
- `api`, `web` and `worker-github` sit on the `edge` network (the web server,
  GitHub API access and AI providers need egress); the core `worker`,
  PostgreSQL and Redis stay on the internal-only network. `worker-github`
  publishes no ports (metrics/health remain container-internal at `:9091`).
- Token revocation, scope enforcement, single-workspace isolation, webhook HMAC
  verification before parsing, and AI consent are enforced server-side.
- Runtime images currently include the built workspace (including
  devDependencies); slimming runtime images is a tracked follow-up.
