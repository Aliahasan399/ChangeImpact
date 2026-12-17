# Phase 8 implementation report

Evidence-backed record of Phase 8 (ADR-035). Each section is appended when
its milestone is verified; the final release assessment is added in P8-11.

## P8-6 closure (containers)

- PR #56 merged at `00e4750`; confirmation follow-up PR #57 merged at
  `1d4cdc2` (worker tuning env shared with `worker-github`, separate
  core/GitHub-profile backup/restore commands, queue/egress doc corrections).
- Exact-head CI green on both PRs (12/12 checks on `46173d8`); post-merge CI
  6/6 green on `1d4cdc2`, and 6/6 on `00e4750` after rerunning one known-flaky
  Windows process-tree test leg.
- Hardened smoke on the rebuilt worker image + hardened compose: five
  services healthy, API `/health`, `/ready`, `/metrics` 200, web `/login` 200,
  worker `/readyz` ready, BullMQ `scheduler` queue holds the repeatable
  `scanner` and `retention` jobs.

## P8-7 CLI npm packaging and single-binary evaluation

**Branch:** `feat/phase8-p8-7-cli-packaging` (base `1d4cdc2`).

### Delivered

- Root MIT `LICENSE`; all 15 workspace packages and root bumped to `1.0.0`;
  `CLI_VERSION` bumped to `1.0.0`; `license: "MIT"` on every package.
- Exactly the ten-package CLI closure is un-privatized with `repository`,
  `homepage`, `bugs`, `engines.node >= 24`, `publishConfig.access: "public"`,
  descriptions/keywords, and publish `files` excluding source maps and
  `.tsbuildinfo`. `@changeimpact/github`, `api`, `worker`, `web`, and
  `observability` remain private.
- `apps/cli/README.md` with install/usage/offline/exit-code notes.
- Packaging scripts under `scripts/release/`:
  `pack-cli.mjs`, `verify-cli-packages.mjs`, `smoke-install-cli.mjs`, with
  the closure definition in `cli-closure.mjs`.
- CI `clean-install` matrix job (Ubuntu, Windows, Intel macOS `macos-15-intel`
  + Node 24) that builds, packs, verifies, and clean-room installs the
  tarballs, then exercises the installed bin. (Hosted arm64 `macos-latest`
  jobs could not acquire a runner on 2026-12-16; the Intel macOS image
  provides the macOS clean-install leg.)
- Contract test `test/release-packaging.test.ts`.
- Documentation: [`docs/PACKAGING.md`](PACKAGING.md), ADR-035 A20.

### Verification evidence

Local Windows (`Node v26.5.0`, pnpm 11.9.0; CI Node 24 is authoritative):

- `pnpm build`: 15/15 tasks successful.
- `node scripts/release/pack-cli.mjs release-artifacts/cli`: 10 tarballs,
  total 362,883 bytes (CLI tarball 28,517 bytes); manifest SHA-256 recorded.
- `node scripts/release/verify-cli-packages.mjs release-artifacts/cli`:
  verified; LICENSE present in every tarball, no workspace ranges, no
  maps/tsbuildinfo/sources/tests.
- `node scripts/release/smoke-install-cli.mjs release-artifacts/cli`: clean
  npm install (~31 s), `--version` `1.0.0`, deterministic scan (2 files,
  3,417 bytes), git-backed `analyze --worktree` produced 1 finding, dynamic
  `@changeimpact/postgres-store` import ok, no private packages installed.
- Targeted Vitest + lint/typecheck/CI evidence recorded in the execution
  ledger after the commit.

### First independent review (CHANGES REQUIRED → fixed)

- **Medium — emitted report tool versions:** `TOOL_VERSION`,
  `ANALYZER_TS_VERSION`, `REPO_INTEL_VERSION`, and `GIT_INTEL_VERSION` were
  still `0.1.0` even though packages/CLI were `1.0.0`. All four constants are
  now `1.0.0`; golden scan/change/impact fixtures were updated, and the
  contract test asserts all four constants against `RELEASE_VERSION`.
- **High (found by first CI run) — POSIX npm bin symlink:** executing
  `node_modules/.bin/changeimpact` printed nothing on Ubuntu/macOS because
  the direct-invocation guard compared `import.meta.url` with the unresolved
  symlink path. The guard now resolves `realpath` before comparing; the
  clean-install smoke on all three OSes exercises the installed bin.
- **Low — script/docs hygiene:** smoke script now separates positional/flag
  parsing (works with bare `--keep`), `--keep` alone against failure retention
  was removed in favor of always cleaning up unless `--keep`; docs avoid
  claiming the P8-8 release workflow already exists; tarball sizes refreshed.
- Re-verified locally: affected golden tests
  (`fixture-c`/`fixture-d`/`fixture-e`, `repo-intel/scan`,
  `release-packaging`) 30 passed + 1 skipped; pack/verify/clean-room smoke
  green.
- **CI follow-up on `c2eeb68`:** `packages/report/test/change-report.test.ts`
  still asserted the emitted `tool.version` was `0.1.0` (updated to `1.0.0`);
  the macOS clean-install leg failed on `analyze` because the Git ABI gate
  intentionally supports Windows/Linux only (ADR-030). The smoke now skips
  only the git-backed analyze on macOS and still verifies the installed bin,
  deterministic scan, and Prisma dynamic import there; macOS's limitation is
  documented in the CLI README and PACKAGING.md. Ubuntu clean-install passed
  on `c2eeb68`, confirming the symlink fix. Report + packaging tests: 32
  passed (27 in `packages/report/test` + 5 in `test/release-packaging.test.ts`).
- **Runner availability follow-up:** hosted `macos-latest` (arm64) clean-install
  jobs on `ac09564` were cancelled twice without acquiring a runner
  ("not acquired by Runner ... after multiple attempts", capacity notice).
  The clean-install matrix now targets `macos-15-intel` for the macOS leg;
  all other 17 checks on `ac09564` were green.

### Single-binary evaluation (measured; decision: npm primary)

Prototype built locally with `esbuild@0.28.2` (temporary, not a project
dependency) and Node `v26.5.0` `--build-sea`:

| Check | Normal npm CLI | Single executable (SEA) |
| --- | --- | --- |
| Artifact size | 28,517 B CLI tarball (362,883 B closure before external deps) | 19,283,613 B JS bundle; 123,479,880 B executable |
| `--version` | `1.0.0` | `1.0.0` |
| Cold start (15 runs, spawn-to-exit, local Windows, noisy) | median 833.4 ms, p95 2057.1 ms | median 611.2 ms, p95 1002.2 ms |
| `scan` on typed fixture (`Map`, interfaces, async functions, type refs) | 9 edges | **7 edges** — missing `symbol-reference`/`type-reference` edges |
| Dynamic PostgreSQL store path | reached expected `P1001` connection error | **crashed**: `path` argument received `undefined` from bundled Prisma `import.meta.url` |

**Decision:** npm remains the primary and only v1 distribution. The SEA
prototype fails *analysis parity* (not only packaging/startup): the
TypeScript compiler API needs its on-disk library `.d.ts` files, and the
generated Prisma client relies on `import.meta.url` plus a dynamic runtime
WASM import. A single-file bundle silently loses type edges, violating the
determinism/evidence contract. Revisit after Node 24 LTS supports a stable
embedded-asset/VFS workflow with cross-platform parity verification. Full
method and caveats: [`docs/PACKAGING.md`](PACKAGING.md).

## P8-8 Supply chain: pinned actions, license audit, SBOM, provenance, release workflow

**Branch:** `feat/phase8-p8-8-supply-chain` (base `c7dac9d`, P8-7 merge).

### Delivered

- All third-party GitHub Actions pinned to full 40-hex commit SHAs in
  `ci.yml` and the new `release.yml`, enforced by contract tests.
- `release.yml`: tag-triggered `v*.*.*` release workflow; manual
  `workflow_dispatch` runs only the `build-release` verification job (never
  publish/release). Jobs: `build-release` (build, lint/typecheck, tag↔version
  check, frozen audit, pack/verify, license audit, SBOM, clean-room smoke,
  checksums, artifact upload), `publish` (checksum verification, GitHub
  provenance attestations via pinned `actions/attest-build-provenance`,
  OIDC trusted-publishing npm step gated on repository variable
  `NPM_TRUSTED_PUBLISHING_ENABLED`), `github-release` (contents: write only;
  re-verifies checksums; creates or idempotently updates the release assets).
  `id-token: write` exists only in the `publish` job; no long-lived npm token.
- Scripts: `dependency-graph.mjs` (shared installed-tree production graph
  resolver), `audit-licenses.mjs` (production dependency license gate with
  documented sharp/libvips exception, code-point ordering, platform-tagged
  report), `generate-sbom.mjs` (deterministic offline CycloneDX 1.6 from the
  pinned installed CLI closure tree, workspace tarball SHA-256 hashes and
  closure metadata attached), `generate-checksums.mjs` (generate + `--verify`
  with duplicate/unlisted-file rejection), `check-release-tag.mjs`,
  `publish-cli.mjs` (preflight all hashes, then `pnpm publish --provenance`
  in dependency order).
- CI `supply-chain` job runs `pnpm audit --prod --audit-level high`, build,
  tag check, pack/verify, license audit, SBOM, and checksum verification on
  every push/PR. `ci.yml` has top-level `permissions: contents: read`.
- `pnpm-workspace.yaml` override `effect: 3.22.1` for
  GHSA-7589-6fvf-x4pw (Prisma's `@prisma/config@7.10.1` pinned 3.20.0);
  no extra SBOM generator dependency (direct deterministic CycloneDX writer).
- Docs: `docs/PACKAGING.md` release/supply-chain/operator-prerequisite
  section; ADR-035 A21; ledger.

### Verification evidence (local, Windows)

- `pnpm install --no-frozen-lockfile --store-dir ...` then
  `pnpm install --frozen-lockfile --offline`: lockfile consistent.
- `pnpm audit --prod --audit-level high`: **No known vulnerabilities found**
  (effect resolved to 3.22.1).
- `pnpm --filter @changeimpact/postgres-store generate` and
  `prisma migrate deploy` succeed with the override; generated client
  unchanged.
- `audit-licenses.mjs`: 139 production dependencies, 0 failures, 1 documented
  exception (`@img/sharp-win32-x64`), 46 uninstalled optional platform
  packages skipped; licenses MIT 102, Apache-2.0 14, ISC 14, BSD-3-Clause 6,
  0BSD 1, CC-BY-4.0 1, composite LGPL sharp 1.
- `generate-sbom.mjs`: deterministic offline CycloneDX 1.6; 58 components
  (10 workspace tarballs with SHA-256 hashes + 48 exact installed external
  components), 59 dependency entries; byte-identical across reruns.
  `@cyclonedx/cyclonedx-npm` removed; `pnpm audit --prod` remains clean.
- `publish-cli.mjs --dry-run`: all 10 tarballs preflighted and accepted by
  `pnpm publish --dry-run` in dependency order (run before the SBOM generator
  swap; publish script unchanged).
- `node_modules/.pnpm` has only `effect@3.22.1` (no `effect@3.20.0`), and
  `@cyclonedx/cyclonedx-npm` is absent after removal; `pnpm install
  --frozen-lockfile --offline` passes.
- Full release-asset sequence in `release-artifacts/release`: pack (10
  tarballs) → verify → license report → SBOM → clean-room smoke (18.3 s,
  version 1.0.0, deterministic scan, analyze 1 finding, Prisma import ok) →
  `SHA256SUMS` (13 files) → `--verify`: all green.
- `pnpm typecheck`: 30/30; `pnpm lint` clean; contract tests 7/7; both
  workflow YAML files parse.
- **Review pass fixes (CHANGES REQUIRED → resolved):**
  - Removed a UTF-8 BOM from `release.yml` that would make GitHub reject
    the workflow (`Unexpected value`); both workflow files are now asserted
    BOM-free and LF in contract tests. (Working around PowerShell's
    `Set-Content -Encoding utf8` BOM behavior.)
  - Added top-level `permissions: contents: read` to `ci.yml`.
  - `release.yml` passes the tag through `env: RELEASE_TAG` instead of shell
    interpolation of `${{ inputs.tag || github.ref_name }}`.
  - Removed hardcoded `v1.0.0` / SBOM filename from workflows: the SBOM
    script now uses its version-derived default filename in CI too, and
    `check-release-tag.mjs --expect-release-tag` derives the expected tag
    from `RELEASE_VERSION`.
  - **SBOM fidelity/cleanup:** replaced the temp npm-lock resolution (which
    queried the live registry and could pick versions differing from the
    audited pnpm tree, e.g. `@types/node@26.6.12` vs pinned `26.6.11`, and
    leaked temp dirs on `process.exit`) with a deterministic, offline
    CycloneDX 1.6 generator built on the shared installed-tree graph module
    (`scripts/release/dependency-graph.mjs`); removed
    `@cyclonedx/cyclonedx-npm` and updated the lockfile. The new SBOM has 58
    components local Windows (10 workspace + 48 external exact pinned
    versions), 59 dependency entries, is byte-identical across reruns
    (`sha256 c67cb051…` after repack), and matches the installed closure
    exactly.
  - **Checksum verifier:** `--verify` now rejects duplicate entries and
    unlisted files using a verified-path set (tested with a forged duplicate
    `SHA256SUMS`: rejected with duplicate + unlisted errors) and uses
    code-point ordering.
  - **Audit determinism:** license audit uses code-point sorting via the
    shared graph module and records `platform: { os, arch }`; report ordering
    no longer uses locale-sensitive `localeCompare`.
  - **Workflow tests:** contract tests now assert BOM-free workflows,
    `ci.yml` top-level `contents: read`, tag-push guards on both publish and
    github-release blocks, `contents: write` only in github-release,
    `attestations: write` only in publish, env-passed tag validation, and no
    long-lived token references. Docs now include npm trusted-publisher
    2-day first-publish expiry, the post-2026-09-03 staged-publishing default
    requiring "Allow npm publish", and partial-publish recovery guidance.
- **Closure:** PR #59 merged at `00b658e`; exact-head CI 20/20 on
  `d1931f5`; confirmation APPROVE; post-merge CI 10/10. The manual
  `workflow_dispatch` dry-run on `main` (run 49956863205) completed with
  `build-release` success and `publish`/`github-release` skipped as designed.
- Real npm publication is **not** attempted: `@changeimpact` scope ownership
  and trusted-publisher configuration are external operator prerequisites;
  the publish step remains disabled until the repository variable is set.

## P8-9 Backup, restore, and rollback

**Branch:** `feat/phase8-p8-9-backup-restore` (base `00b658e`, P8-8 merge).

### Delivered

- `packages/postgres-store/src/backup.ts`:
  `createServerBackup`/`restoreServerBackup` with manifest schema
  `changeimpact-backup@1`; password split into `PGPASSWORD` for
  `pg_dump`/`pg_restore`; shallow error messages (no connection strings or raw
  tool output); refuses existing backup output, non-empty target artifact
  directory, and non-empty target database; verifies every backup hash before
  target writes; restores DB in one transaction, copies artifacts, then
  re-queries migrations, table set/counts, artifact references, and a
  `server_meta` smoke query. Table counts tolerate schemas predating the
  latest migration for the previous-version rollback drill.
- CLI `changeimpact server backup --database-url ... --artifacts-dir <abs>
  --out <abs>` and `changeimpact server restore --backup <abs>
  --target-database-url ... --artifacts-dir <abs>`; relative paths rejected
  before PostgreSQL access (`apps/cli/test/server-backup.test.ts`).
- `docs/BACKUP_RESTORE.md` runbook (manifest contents, consistency
  prerequisite, encryption with age/openssl, NEW-database restore, forward
  migrations for older backups, previous-version rollback drill, periodic
  restore drill checklist, rollback hierarchy) and SELF_HOSTING.md link.
- CI `postgres` job installs PostgreSQL 17 client tools (`pg_dump`/
  `pg_restore`) from PGDG and runs the new backup/restore suite.
- ADR-035 A22.

### Verification evidence (local, Windows + Docker PostgreSQL 17)

- `packages/postgres-store/test/backup-restore.test.ts`: **8 passed**
  (`--no-file-parallelism`) against disposable databases in local
  `ci-pg17` using temporary pg_dump/pg_restore wrappers that exec into the
  container (the same test runs in CI with native PostgreSQL 17 client tools),
  with the wrapper and temp directories deliberately placed under paths
  containing spaces to verify Windows `.cmd` quoting: manifest/no-secrets/
  no-host-paths, existing-output refusal, corrupted dump rejected before
  target changes, tampered-artifact/unsafe-manifest-path/non-empty-target-
  artifact-dir refusals, full restore + `validateReady` + restored report
  text (pre-existing empty target artifact dir published via staging),
  previous-version drill (backup at 3 migrations lacking `audit_events` →
  restore → `prisma migrate deploy` applies migration 4 → `validateReady`
  passes → report readable), non-empty target database refusal, and a real
  restore from an offsite-copied backup.
- `apps/cli/test/server-backup.test.ts`: 2 passed.
- Closure build (`turbo run build --filter=@changeimpact/cli...`): 10/10.
- `pnpm typecheck`: 30/30; CLI + migrate-storage + release packaging suites:
  85 passed + 10 skipped (includes CLI args 2/2); lint clean after removing
  an unused type alias.
- **Review-fix pass:** SELF_HOSTING manual restore no longer extracts over the
  live volume (new DB + new artifact volume then switch); Windows `.cmd`
  quoted arguments use raw `windowsVerbatimArguments` with spaced-path
  verification; backup output containment resolves real paths/symlinks;
  dump/artifact hashing and copying stream instead of buffering (restore maps
  paths O(1)); restore stages artifacts in a sibling temp directory and
  publishes only after DB verification (pre-existing empty target dir stays
  empty on failure; throwaway target DB must be discarded per runbook);
  actual offsite-copy restore plus tampered/unsafe/non-empty tests added;
  Compose CLI backup/restore recipes made executable with temporary port
  override, new DB, and new artifact volume/switch override.
- **Confirmation follow-up:** BACKUP_RESTORE.md now explicitly documents that
  a failure after `pg_restore` commits leaves the throwaway target DB
  populated and it must be discarded/recreated (while staged artifacts/target
  artifact dir stay clean); Compose recipes chown the exported host artifact
  copy to the operator, chown the restored volume to 1000:1000 for the `node`
  container user, and wait for PostgreSQL health via `up -d --wait postgres`;
  `isInsideOrEqual` is root-path safe.
- **CLI end-to-end check:** actual built CLI `server backup` → `server
  restore` against disposable local DBs (`ci_cli_src` → `ci_cli_dst`) with
  spaced output/artifact/wrapper paths succeeded: backup manifest 4
  migrations/11 tables/dump 25,985 B; restore ok with 0 artifacts and empty
  restored artifact directory. Disposable DBs were dropped afterwards.
- Full CI gates: `7e6f4a7` exact-head CI 20/20; confirmation APPROVE; PR #60
  merged at `a883db8`; post-merge CI result recorded in the ledger.

## P8-10 Load gate and clean-install verification

**Branch:** `feat/phase8-p8-10-load-clean-install` (base `a883db8`, P8-9 merge).

### Delivered

- `scripts/load/read-benchmark.mjs` (root script `bench:reads`): fresh-DB
  precondition, deterministic PostgresServerStore seeding (20 repositories,
  300 completed runs, 16 read tokens, 17 findings + 21 evidence per run,
  52,562-byte impact + 16,490-byte change reports, 20,715,600 bytes of
  artifacts), real Fastify app over loopback HTTP on an ephemeral port,
  open-loop 50 RPS for 20 s (1000 requests) across nine read endpoints,
  token rotation so the API rate limit stays enforced, full body consumption,
  per-endpoint and overall p50/p95/p99/mean/max, error rate, achieved RPS,
  JSON output, and non-zero exit when errors > 0 or p95 >= 300 ms.
- CI `load` job (ubuntu-latest, Node 24, `postgres:17-alpine` service, migrate
  deploy, build, benchmark) enforces the read gate on every push/PR.
- `docs/PERFORMANCE.md` Phase 8 read-gate section and
  `docs/CLEAN_INSTALL.md` (requirements, npm install after publication,
  source clean-room verification, per-OS notes/troubleshooting, evidence).
- ADR-035 A23; ledger.

### Verification evidence

- Local secondary run (Windows x64, Node v26.5.0, Docker Desktop PostgreSQL
  17, 50 RPS × 20 s): p50 22.02 ms, p95 39.12 ms, p99 51.76 ms, mean
  23.91 ms, max 114.54 ms, achieved 49.96 RPS, error rate 0 (1000 × HTTP 200),
  acceptance p95 < 300 ms passed.
- Earlier quick local smoke (100 runs, 8 s) also passed; local seed time in
  the full run was slow due Docker Desktop fsync recovery (not latency
  measured after warm-up); CI is authoritative.
- **CI load job on `7fa0ac4`** (run 154038187660; Ubuntu, Node v24.22.3,
  Linux x64, postgres:17-alpine; seed 4,744.3 ms): p50 3.68 ms, p95 5.02 ms,
  p99 7.94 ms, mean 3.68 ms, max 14.63 ms, achieved 50.04 RPS (1000 requests
  in 19.98 s), error rate 0 (1000 × HTTP 200), acceptance passed. Both load
  checks (push + PR events) passed in ~80 s; only a known-flaky Windows test
  leg needed a rerun.
- Clean-install matrix: Ubuntu, Windows, and Intel macOS (`macos-15-intel`)
  legs pass in CI — P8-7 exact-head `f7d3f58` CI 18/18; P8-8 merge `00b658e`
  post-merge CI 10/10; P8-9 merge `a883db8` post-merge CI 10/10 (main
  post-merge runs have 10 checks; PR/push pairs have duplicated checks).
  Local Windows clean-room smoke previously passed (version 1.0.0,
  deterministic scan, git analyze 1 finding, Prisma dynamic import, no
  private packages).
- **Review-fix pass (5 Low):** token count is now derived from overridden
  RPS/duration so the 300 req/min/token limit is never exceeded (16 tokens
  for defaults, unchanged dataset/CI numbers); removed unused endpointCounts;
  corrected CLEAN_INSTALL schema version (`impact-report@1.1`) and
  dependency list; corrected CI check-count evidence to separate exact-head
  vs post-merge totals; recorded CI load numbers and refreshed ledger state.
- **Closure:** P8-10 fixes `bcfadaf` exact-head CI 22/22; confirmation APPROVE;
  PR #61 merged at `99eb4ba`; post-merge CI 11/11 green. CI load job on the
  fix commit also passed (same default workload: seed 4,744.3 ms; p50 3.68 ms,
  p95 5.02 ms, p99 7.94 ms, 50.04 RPS, 0 errors).

## P8-11 v1.0.0 release, final verification, and assessment

**Branches:** `release/v1.0.0` (PR #62, docs/release assessment, base `99eb4ba`, merged `69b2e81`) and `docs/v1.0.0-release-evidence` (post-release evidence record).

### Delivered

- README Phase 8 complete status, v1.0.0 install/quickstart, and documentation
  index; DEVELOPMENT_ROADMAP Phase 8 marked complete with the full milestone/PR
  list and verified release reference.
- Final release evidence and operator-prerequisite instructions: the
  tag-triggered release workflow builds/verifies/attests artifacts (build,
  lint/typecheck, pack/verify, license audit, CycloneDX SBOM, clean-room smoke,
  SHA256SUMS), attaches GitHub provenance attestations, gates npm publishing on
  `NPM_TRUSTED_PUBLISHING_ENABLED`, and creates the GitHub Release.
- No code changes after P8-10: version remains `1.0.0` across all manifests,
  CLI/report tool constants, and release scripts (contract-tested).

### Release execution (verified)

- **Release PR:** PR #62 (`release/v1.0.0`) merged at `69b2e81` after exact-head
  CI 22/22 on `e3c5948` and confirmation APPROVE. Post-merge CI checks on
  `69b2e81` all succeeded (push CI matrix plus release workflow checks).
- **Tag:** annotated tag `v1.0.0` on commit `69b2e81` (tag object
  `49ab509f033279fd8133bb29c768a5c87affc45f`), pushed to origin.
- **Release workflow:** run
  [`49985528305`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/49985528305)
  (event `push`, head branch `v1.0.0`, head SHA `69b2e81`, completed
  **success**, 2026-12-17T05:40:14Z → 05:42:14Z):
  - `build-release`: success — frozen install, production advisory audit,
    build, generated Prisma client freshness, lint/typecheck, tag/version
    check, pack + verify 10 tarballs, license audit, CycloneDX 1.6 SBOM,
    clean-room install smoke, SHA256SUMS generate + verify, artifact upload.
  - `publish`: success — downloaded artifacts, verified checksums,
    **Attest release artifacts** success, **Publish npm packages (trusted
    publishing / OIDC)** **skipped** because `NPM_TRUSTED_PUBLISHING_ENABLED`
    is unset, skipped-publication note success. No long-lived npm token used.
  - `github-release`: success — downloaded artifacts, re-verified checksums,
    created GitHub Release.
- **GitHub Release:** <https://github.com/Aliahasan399/ChangeImpact/releases/tag/v1.0.0>
  (release id `485891791`, target `v1.0.0`, draft false, prerelease false) with
  **14 assets**:
  - ten CLI closure tarballs `changeimpact-{ai,analyzer-ts,cli,core,engine,git-intel,postgres-store,repo-intel,report,server-store}-1.0.0.tgz`
    (8,141-132,651 bytes; CLI tarball 28,756 bytes, sha256
    `54513123d998101dc3bc2dddacffe5963c82d56a750575c85e68ce5e88ac859a`);
  - `changeimpact-cli-1.0.0.cdx.json` (29,797 bytes, SHA-256
    `6764f341518c12cc0ac654997979c354a03246a7e42100a435891e6ac0fbdd93`);
  - `license-report.json` (24,249 bytes, SHA-256
    `d1103800508125881c78d906b9d115a6e63dd9e20ce1a1bebbd38ae966976907`);
  - `cli-packages-manifest.json` (2,451 bytes, SHA-256
    `485117deefd05fe58cba597271b5d2d145c76ca33a3eb08ae9a8723fc263b98e`);
  - `SHA256SUMS` (1,254 bytes, SHA-256
    `d7a434468e9f7437efeff7628ded7f2fbfb915ca3e503e43d881e7903192de18`).
- **Provenance attestations:** GitHub attestation API returned one attestation
  bundle each for `sha256:d7a434…` (`SHA256SUMS`) and `sha256:545131…` (CLI
  tarball), confirming the `actions/attest-build-provenance` step generated
  repository attestations for the release subjects.
- **npm publication:** not performed; no npm package was published. The
  publish job's OIDC/npm step was skipped pending operator configuration.

### Phase 8 acceptance summary

- Server mode processes runs end-to-end through PostgreSQL + outbox + BullMQ
  workers with persistence, progress events, reports, lease/fence safety,
  cancellation, retry for dead-lettered runs, and idempotent GitHub delivery
  (P8-3/P8-4 tests and CI postgres job).
- API read performance: documented 50 RPS mixed-read gate at 50 RPS x 20 s
  (1000 requests), seeded 20 repos / 300 runs / 17 findings + 21 evidence per
  run; CI p50 3.68 ms / p95 5.02 ms / p99 7.94 ms / 0 errors (target p95 <
  300 ms); local Windows/Docker secondary p95 39.12 ms.
- Security checklist (ADR-033/035): loopback bind default, hashed bearer
  tokens shown once, scopes, single-workspace 404 isolation, report gap-detail
  absolute-path sanitization + 500-char truncation plus AI payload gap-detail
  secret redaction, CORS allowlist, rate/body limits, AI off by default with
  server-side consent, webhook HMAC before parsing, no repo code/config
  execution, Git only via `git-intel`, recursive Pino redaction, low-cardinality
  metrics, health vs readiness, telemetry off (no external sink).
- Clean installs verified clean-room on Ubuntu, Windows, and Intel macOS in CI
  (`clean-install` job); npm install-from-registry awaits only publication.
- Supply chain: SHA-pinned workflows, license audit (139 prod deps, 0 failures,
  1 documented optional sharp/libvips exception), deterministic offline
  CycloneDX 1.6 SBOM (58 components locally, exact installed closure), checksums,
  OIDC provenance/trusted-publishing workflow, `pnpm audit --prod` clean via
  `effect@3.22.1` override.
- Backup/restore: verified manifest+hash backup, new-DB restore, artifact
  staging, previous-version 3-to-4 migration drill, 8 PG tests, executable
  Compose switch recipe and encryption/rollback runbook.
- Phases 0-7 regression: full CI matrix (unit/integration, coverage, e2e
  Playwright/axe/Lighthouse, postgres integration with PG17 clients,
  clean-install matrix, supply-chain, load) green on the final commits;
  Windows test-suite flakiness in the process-tree termination and worktree
  AD tests was handled by rerunning failed legs, never by weakening tests.

### Final assessment

**IMPLEMENTED — AWAITING EXTERNAL RELEASE PREREQUISITES** (ADR-035 R-K wording).

Phase 8 is complete: all implementation, verification, documentation, release
PR merge, tag `v1.0.0`, release workflow, provenance attestations, and GitHub
Release assets are verified. The outstanding **external** prerequisite is npm
publication of `@changeimpact/cli` and its nine workspace dependencies: an
operator must control the `@changeimpact` npm scope, configure trusted
publishers for all ten package names pointing at
`Aliahasan399/ChangeImpact` / `release.yml` (completing each new trusted
publisher's first publish within 2 days and enabling "Allow npm publish" for
post-2026-09-03 configurations), then set the repository variable
`NPM_TRUSTED_PUBLISHING_ENABLED=true` and re-run the tag workflow. No npm
publication is claimed. **npm closure preflight (2026-12-17):** all 14
v1.0.0 release assets were re-downloaded from GitHub Release `485891791` and
verified (`SHA256SUMS` 13/13, package verifier exit 0, `gh attestation verify`
returned one verified attestation per asset for all 14 with signer workflow
`Aliahasan399/ChangeImpact/.github/workflows/release.yml`). Public registry
GETs returned HTTP 404 for all ten package names, `npm whoami` required
authentication, and `npm trust list` returned 401 for every package. Because
`npm trust` requires an existing package, write access and account 2FA before
trusted publishers can be configured, no trusted-publisher mutations, variable
changes or workflow reruns were performed; 0 of 10 packages are published and
trusted publishing remains blocked on operator bootstrap of the package names.
The workflow itself needs no change (Node 24.22.3 ships npm 11.19.1, pnpm
11.9.0 has OIDC exchange support, direct publish requires
`--allow-publish`). Known non-blocking follow-ups documented in ADR-035:
runtime images include devDependencies (slimming follow-up), Compose
secrets-file/`*_FILE` support, macOS Git-backed analysis unsupported by the
ADR-030 ABI gate, single-binary packaging deferred, hosted arm64 macOS runner
capacity (matrix uses Intel macOS). No Phase 9 work was started.
