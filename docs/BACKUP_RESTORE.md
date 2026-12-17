# Backup, restore, and rollback runbook

ChangeImpact server mode keeps authoritative state in PostgreSQL and report
artifacts on the artifact volume (`/data` in Compose). This runbook defines
how to back up both consistently, verify and restore into a **new** database,
and roll back safely. Implementation: `createServerBackup` /
`restoreServerBackup` in `@changeimpact/postgres-store` and the
`changeimpact server backup|restore` CLI commands (ADR-035 R-I), covered by
`packages/postgres-store/test/backup-restore.test.ts`.

## What a backup contains

`changeimpact server backup` writes a new directory containing:

| Entry | Content |
| --- | --- |
| `database.dump` | `pg_dump --format=custom --no-owner --no-privileges` snapshot of PostgreSQL |
| `artifacts/` | byte-for-byte copy of the artifact store (`reports/<runId>/impact.json`, `change.json`, etc.) |
| `manifest.json` | schema format, tool version, timestamp, PostgreSQL server version, applied Prisma migration names, row counts per schema table present, artifact-record count, dump size/SHA-256, and the sorted artifact list with size/SHA-256 |

The manifest contains **no connection strings, credentials, or absolute host
paths**. The dump and artifacts do contain server data (token hashes, audit
records, report contents), so backups must be protected and encrypted at rest
by the operator (below).

## Consistency prerequisite

Stop all writers before backing up: `api`, `worker`, and (when the GitHub
profile is active) `worker-github`. `pg_dump` gives a consistent database
snapshot in its own right, but the artifact tree is copied separately by this
tool; quiescing writers guarantees the database artifact references and the
copied files describe the same point in time. The backup verifies that every
`artifact_records` row has a matching file and SHA-256; a mismatch aborts and
removes the partial output directory.

`pg_dump` and `pg_restore` must be installed on the machine running the CLI,
and their major version must be equal to or newer than the PostgreSQL server
(e.g. PostgreSQL 17 client tools for PostgreSQL 17). They can be overridden
with `CHANGEIMPACT_PG_DUMP` / `CHANGEIMPACT_PG_RESTORE` (for example a wrapper
around containerized client tools). Under Compose, the API image does not ship
`pg_dump`; use the Compose recipe below from a host with PostgreSQL 17 client
tools, or use the manual `pg_dump` container commands in
[SELF_HOSTING.md](SELF_HOSTING.md) and preserve the same contents (those
manual commands do not produce a manifest or perform hash verification).

## Create a backup (host CLI against Compose)

The default Compose stack keeps PostgreSQL internal and artifacts in the
named volume `changeimpact_artifacts`. To use the verified CLI with Compose:

```sh
docker compose stop api worker            # add "worker-github" with --profile github if active

# 1. Copy the artifact volume to a host directory (read-only mount of the
#    volume) and give the host operator ownership of the copied tree.
mkdir -p ./artifacts-live
docker run --rm -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
  -v changeimpact_artifacts:/from:ro \
  -v "$PWD/artifacts-live":/to alpine:3.22 \
  sh -c 'cp -a /from/. /to/ && chown -R "$HOST_UID:$HOST_GID" /to'

# 2. Temporarily expose PostgreSQL on loopback only via an override file.
cat > compose.backup.yml <<'YAML'
services:
  postgres:
    ports:
      - "127.0.0.1:55432:5432"
YAML
docker compose -f docker-compose.yml -f compose.backup.yml up -d --wait postgres

# Load POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB from .env (password must
# be URL-safe, as required by .env.example) and run the verified backup:
set -a; . ./.env; set +a
changeimpact server backup \
  --database-url "postgresql://${POSTGRES_USER:-changeimpact}:${POSTGRES_PASSWORD}@127.0.0.1:55432/${POSTGRES_DB:-changeimpact}" \
  --artifacts-dir "$PWD/artifacts-live" \
  --out "$PWD/backups/changeimpact-$(date +%Y%m%dT%H%M%SZ)"

# 3. Remove the temporary port exposure and restart the writers only after the
# backup command succeeded.
docker compose -f docker-compose.yml -f compose.backup.yml stop postgres
docker compose up -d --wait postgres
docker compose start api worker
```

If you prefer not to expose PostgreSQL at all, run the CLI from a host that can
reach the database network/VPN instead, or use the unverified container
commands in SELF_HOSTING.md. Keep `compose.backup.yml` out of version control.

## Create a backup (host CLI with local PostgreSQL + artifacts directory)

```sh
docker compose stop api worker            # add "worker-github" with --profile github if active

changeimpact server backup \
  --database-url "$DATABASE_URL" \
  --artifacts-dir /srv/changeimpact/data \
  --out /backups/changeimpact-$(date +%Y%m%dT%H%M%SZ)

docker compose start api worker
```

- `--out` must not already exist; the directory is created with owner-only
  permissions where the platform supports them.
- The command prints the manifest JSON on stdout and exits non-zero on any
  dump, read, or hash-verification failure (removing the partial directory).
- `databaseUrl` is passed to `pg_dump` with the password split into the child
  environment (`PGPASSWORD`) instead of being echoed; errors never include
  connection strings or raw tool output.

## Encrypt backups at rest (operator-managed)

The tool intentionally does not encrypt backups. Example flows:

```sh
# age (recommended)
tar -C /backups/changeimpact-20261217T000000Z -czf - . \
  | age -r "$AGE_RECIPIENT" > /backups/changeimpact-20261217T000000Z.tar.gz.age

# openssl fallback (AES-256-CBC + PBKDF2)
tar -C /backups/changeimpact-20261217T000000Z -czf - . \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt \
      -out /backups/changeimpact-20261217T000000Z.tar.gz.enc
```

Decrypt to an empty directory before restore (`age -d -i key.txt ... | tar
-xzf - -C /restore/unpacked` or `openssl enc -d ... -in ... | tar -xzf - -C
/restore/unpacked`). Dev/test fixtures are explicitly unencrypted; never treat
them as production backups.

## Restore into a NEW database and artifacts directory

Restore never overwrites an existing database or non-empty artifact directory.
It verifies the manifest and every backup hash **before** connecting to the
target, refuses a target database that contains any tables, applies the dump
with `pg_restore --single-transaction --exit-on-error --no-owner
--no-privileges`, copies and re-hashes artifacts, then re-queries migrations,
table names/counts, artifact references, and a `server_meta` smoke query.

```sh
# 1. Stop writers / keep them on the old database.
docker compose stop api worker            # + worker-github for github profile

# 2. Create an empty target database (name is an example).
docker compose exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" "changeimpact_restore"'

# 3. Restore the unpacked backup. Artifacts go to a new/empty directory.
changeimpact server restore \
  --backup /restore/unpacked \
  --target-database-url "$RESTORE_DATABASE_URL" \
  --artifacts-dir /srv/changeimpact/data-restored

# 4. If the backup predates the latest schema (restored migrations <
#    expected), apply pending forward migrations to the NEW database:
DATABASE_URL="$RESTORE_DATABASE_URL" DIRECT_URL="$RESTORE_DATABASE_URL" \
  pnpm --filter @changeimpact/postgres-store exec prisma migrate deploy

# 5. Verify and switch services to the restored database + artifact volume.
```

The command prints a JSON result with migration count, table count, total
rows, artifact-record count, and restored artifact count. On any verification
failure it throws a typed store error (`STORE_CONFLICT` for non-empty targets,
`STORE_CORRUPT` for hash/manifest mismatch, `STORE_IO` for tool/connection
failure). Failures before `pg_restore` (manifest/dump/artifact verification or
target precondition checks) leave the old database and target untouched.

**Failed-restore cleanup:** `pg_restore` runs in a single transaction, so a
dump-apply error rolls back. However, if a failure occurs **after** `pg_restore`
commits (for example during post-restore database verification, artifact
staging, or the final directory publish), the **target database already
contains restored tables** and is no longer empty. It must be discarded and
recreated empty before retrying the restore. Artifacts are staged in a sibling
temporary directory and removed on failure, so the target artifact directory
never contains partial files (a target directory that existed empty remains
empty). Never point the failed target database at live services.

### Restore with the default Compose stack (new DB + new volume, then switch)

```sh
# 0. Writers stopped; backup unpacked at ./restore/unpacked (encrypted backup
#    decrypted first). compose.backup.yml exposes PostgreSQL on loopback only.
docker compose stop api worker            # + worker-github with --profile github

# 1. Expose PostgreSQL temporarily (wait for health) and create an empty
#    target database.
docker compose -f docker-compose.yml -f compose.backup.yml up -d --wait postgres
docker compose exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" changeimpact_restore'

# 2. Verified restore to the NEW database and a host artifact directory.
set -a; . ./.env; set +a
changeimpact server restore \
  --backup "$PWD/restore/unpacked" \
  --target-database-url "postgresql://${POSTGRES_USER:-changeimpact}:${POSTGRES_PASSWORD}@127.0.0.1:55432/changeimpact_restore" \
  --artifacts-dir "$PWD/artifacts-restored"

# 3. Copy verified artifacts into a NEW named volume (never overwrite the live
#    one). The API/worker containers run as UID/GID 1000 (node), so set the
#    restored tree ownership accordingly.
docker volume create changeimpact_artifacts_restored
docker run --rm -v changeimpact_artifacts_restored:/to \
  -v "$PWD/artifacts-restored":/from:ro alpine:3.22 \
  sh -c 'cp -a /from/. /to/ && chown -R 1000:1000 /to'

# 4. Close the temporary port exposure and wait for the postgres container.
docker compose -f docker-compose.yml -f compose.backup.yml stop postgres
docker compose up -d --wait postgres

# 5. Switch Compose to the restored DB/volume via an override file.
cat > compose.switch.yml <<'YAML'
volumes:
  artifacts:
    external: true
    name: changeimpact_artifacts_restored
YAML

# Apply pending forward migrations to the restored DB (no-op if current) and
# start services against the restored database and volume.
POSTGRES_DB=changeimpact_restore docker compose -f docker-compose.yml -f compose.switch.yml run --rm migrate
POSTGRES_DB=changeimpact_restore docker compose -f docker-compose.yml -f compose.switch.yml up -d api worker web
# GitHub profile: add --profile github and include worker-github.
```

On Windows PowerShell, set `$env:POSTGRES_DB = "changeimpact_restore"` for the
last two commands and use `${PWD}` for the host path. The restored stack uses
the same `POSTGRES_PASSWORD`; keep the old database and `changeimpact_artifacts`
volume untouched until `/ready` and a report read succeed. If a restore fails
after `pg_restore` commits, drop the target database (`changeimpact_restore`)
and recreate it empty, and remove/recreate the throwaway restored volume before
retrying; the live stack/database/volume were never changed. To roll back
before dropping the old data, stop the restored services and start the
original stack without `compose.switch.yml`. `compose.backup.yml` and
`compose.switch.yml` are operator-local files and should not be committed.

### Restore-to-previous-version drill (migration rollback)

Prisma migrations have no automatic down path (ADR-035 A14). Rollback is
authoritative backup restore, not schema downgrade:

1. Take a backup at the previous release before upgrading, or keep the
   pre-upgrade backup if already taken.
2. To roll back, stop writers, restore that backup into a new database and
   new artifact directory (`server restore` verifies its older migration
   list and table set — e.g. three migrations without `audit_events`).
3. Point the **previous release's** application image/binary at the restored
   database and artifact directory; `/ready` passes because the restored
   `_prisma_migrations` matches that binary's pinned migration list.
4. To move forward again later, run `prisma migrate deploy` / `docker compose
   run --rm migrate` against the restored database; pending migrations apply
   (e.g. the `audit_events` migration) and the current release validates
   readiness.

The automated test suite performs this drill with the first three migrations,
seeds and backs up a report, restores it into an empty database, applies the
fourth migration, and verifies `validateReady` plus the restored report is
readable.

### Periodic restore drill checklist

- Restore the latest encrypted backup into a throwaway PostgreSQL database and
  empty artifacts directory using the exact runbook commands.
- Confirm the command reports verified counts and no hash failures.
- Run `prisma migrate deploy` (if needed), start the API against the restored
  store, check `GET /ready` is 200, read a known analysis run and its
  impact/change report, and verify a token created before the backup still
  authenticates (hashed tokens are restored as-is; raw tokens are never stored).
- Record the drill date, backup manifest hash, resulting counts, and restore
  duration; destroy the throwaway database and directory afterwards.

## Rollback hierarchy

1. **Application rollback (compatible schema):** run the previous image tag
   against the current database when migrations are backward compatible.
2. **Backup restore (authoritative):** restore the pre-change backup into a new
   database and artifact directory as above; this is the only reliable undo for
   schema or data changes.
3. **Forward fix:** preferred after an application-only regression; restore is
   reserved for data/schema corruption or an incompatible migration.

Never restore over the live database or live artifacts directory; always
restore to a new database/directory and switch services after verification.
