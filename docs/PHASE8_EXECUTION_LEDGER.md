# Phase 8 execution ledger

Updated at every verified checkpoint (Part 20 recovery protocol).
On any harness interruption: check `git status`/HEAD first, verify
actual process/CI state, resume from the last verified checkpoint —
never assume a command succeeded or failed.

| Field | Value |
| --- | --- |
| Phase | 8 — Production hardening, PostgreSQL, workers, supply chain, v1 |
| Starting commit | `e43793e` (verified = origin/main at P8-0 start) |
| Current milestone | P8-11 complete / Phase 8 complete; npm release-closure preflight performed -> awaiting operator npm package bootstrap + trusted publishers |
| Current branch | `docs/npm-bootstrap-prereq` (docs clarification PR based on `main` `52b9db7`; release tag `v1.0.0` on `69b2e81`) |
| Base commit | `52b9db734ef9e2f1dac07ea704dc5ec9a37ffc22` (PR #64 ledger alignment merged; post-merge CI 11/11; tag release workflow `49985528305` success) |
| Last verified task | npm release-closure preflight (2026-12-17): tag/release/run identity verified unchanged (main `52b9db7`; tag v1.0.0 annotated `49ab509f...` -> `69b2e81`; release `485891791` 14 assets; run `49985528305` success, npm publish skipped; variable `NPM_TRUSTED_PUBLISHING_ENABLED` unset). Downloaded all 14 release assets; `SHA256SUMS` 13/13 verified; `verify-cli-packages` exit 0; `gh attestation verify --repo Aliahasan399/ChangeImpact --signer-workflow .../release.yml` verified 1 attestation per asset for all 14; manifests/metadata/closure verified. Public registry GETs returned HTTP 404 for all ten package names; `npm whoami` need auth; `npm trust list` E401 for all ten. Per npm docs, `npm trust` requires existing package + write access + account 2FA (npm >=11.15.0); no trust mutations, variable changes, or workflow reruns performed; 0/10 packages published. Docs updated with package-existence bootstrap prerequisite |
| Uncommitted changes | None (this commit) |
| Tests last run | Preflight verification above (all 14 assets checksum + attestation verified). Release workflow `49985528305` success; main `52b9db7` CI green. This docs-only PR runs the 22-check matrix |
| Last passing commit | `52b9db734ef9e2f1dac07ea704dc5ec9a37ffc22` (main; tag `v1.0.0` -> `69b2e81`; release `485891791`) |
| Reviewer status | Three independent npm preflight reviewers APPROVE (no Critical/High/Medium; one Low: document package-existence bootstrap prerequisite -> fixed in this commit); docs PR review pending |
| PR status | #62/#63/#64 merged (`69b2e81`/`e61b046`/`52b9db7`); docs bootstrap-prerequisite PR open |
| CI status | Release workflow `49985528305` success; main `52b9db7` CI green; docs PR CI pending (22 checks) |
| Next exact action | Merge docs bootstrap-prerequisite PR after 22-check CI + review. External operator steps: authenticate npm CLI with 2FA, own `@changeimpact` scope, bootstrap the ten package entries (currently public 404), configure trusted publishers for all ten with `--file release.yml --repo Aliahasan399/ChangeImpact --allow-publish`, set `NPM_TRUSTED_PUBLISHING_ENABLED=true`, rerun tag workflow `49985528305` within 2 days, then verify registry tarballs/provenance/clean-room installs. No Phase 9 work |
| Known blockers | External only: ten package names do not exist publicly (all registry GETs 404; 404 not proof unclaimed), no authenticated npm CLI/2FA session locally, so trusted publishers cannot be configured and publication cannot start. Non-blocking follow-ups in ADR-035: runtime image slimming, Compose secrets files/`*_FILE`, macOS Git-backed analysis unsupported (ADR-030 ABI gate), single-binary deferred, hosted arm64 macOS capacity (matrix uses `macos-15-intel`) |

## Milestone log

- P8-0 design: ADR-035 (storage interface, Prisma schema sketch,
  migration tool, outbox/BullMQ topology, worker claim/lease model,
  observability, Docker, packaging, supply-chain, backup/load plans).
  Versions verified 2026-12-16: prisma/@prisma/adapter-pg 7.10.1
  (8.x is RC-only), pg 8.23.1, bullmq 6.7.15, ioredis 5.11.1,
  pino 10.4.0, prom-client 15.1.3, cyclonedx-npm 7.0.1.
- P8-0 review round: initial independent review returned CHANGES REQUIRED
  (B1–B3, H4–H8, M9–M14, L15); ADR-035 A1–A15 (`dfdebe2`) addressed them.
  Confirmation pass returned APPROVE WITH FINDINGS; A16 closes R1–R5
  (GitHub attempt-scoped job ids + DB scanner backstop, stopped-service
  migration precondition, run `effectiveScanConfig` snapshot, fenced
  heartbeats + privileged requeue operations, `listRunsPage` signature,
  worker `/healthz`+`/readyz`, corrected npm closure).
- P8-0 closed: PR #50 merged `0a3b7a4` (exact-head CI 10/10 after one
  failed-job rerun; post-merge CI 5/5; ancestry verified).
- P8-1 PostgreSQL persistence (branch `feat/phase8-p8-1-postgres-store`,
  commits `5849211` interfaces/file claims, `45b3e95` postgres-store
  package + schema/migration + CI job, `d0873c0` API/CLI wiring):
  pins prisma/@prisma/adapter-pg/@prisma/client 7.10.1, pg 8.23.1,
  @types/pg 8.23.1; report bytes stay in verified file artifacts
  (ArtifactRecord hashes in DB); PG boot recovery no-op (A3);
  claim/heartbeat/requeue fencing implemented in both adapters.
  Note: Prisma 7.10.1 generated types collapse delegate results to
  any[] under TS 6.0.3 and its $transaction Omit type drops delegates;
  adapter uses explicit structural row types + one cast per callback
  (documented in code).
- P8-1 closed: PR #51 merged `53eebb0`; exact-head CI 12/12 (incl.
  new postgres job). Independent review: CHANGES REQUIRED → fix
  rounds (TS2322 cast at `2599515`; HIGH-1/HIGH-2 + MEDIUM/LOW pass
  at `f949809`, 12/12 CI; JSON-null LOW at `df51063`) → APPROVE.
  Lesson recorded: verify with `tsc -b --force` (incremental masked
  a real compile error locally).
- P8-2 file-store migration (branch
  `feat/phase8-p8-2-storage-migration`, base `53eebb0`): outbox
  table pulled forward into P8-2 (A5 seeding needs it; relay/worker
  stay P8-3). Migrator: stopped-source precondition + lock race
  guard, empty-or-same-workspace target precondition (no init()
  side-effects on either side), fail-all corrupt/conflict aborts
  with manifest, source-hash → wx-publish/EEXIST-verify →
  destination-verify artifacts, single-tx idempotent upserts,
  cursor key verbatim, outbox seeding for non-terminal records.
- P8-2 closed: PR #52 merged `a1349dc`; exact-head CI 12/12 +
  post-merge 6/6. Review: CHANGES REQUIRED (H1 CLI --manifest
  mismatch, H2 migration suite not in CI, M1–M8) → fix pass +
  confirmation LOWs (R1 path leak, R2 lock staleness) → APPROVE.
- P8-3 BullMQ worker (branch `feat/phase8-p8-3-bullmq-worker`,
  base `a1349dc`): outbox uniqueness dropped to a plain index so
  requeues insert fresh unpublished rows (jobId scoped per row,
  hyphen-joined — BullMQ v6 rejects ':' in custom ids); relay runs
  in both API and worker; file mode behavior preserved (tick
  dispatcher + in-process execution unchanged); submit()'s
  register-before-enqueue wait loop retained inline by design
  (createRun extracted; waitForTerminal not split out). Fence
  enforcement on appendEvent/saveReports + running-cancel land in
  P8-4 per A6 sequencing.
- P8-3 closed: PR #53 merged `0f75b0e`; exact-head CI 12/12 +
  post-merge 6/6. Review: CHANGES REQUIRED (H1 same-process
  PublicationClaim owner, H2 scanner gated on GitHub config, M1–M5)
  → fix pass + confirmation APPROVE. Notable fixes: per-invocation
  publish owner + lease renewal, unconditional scanner with
  stale-queued-run backstop, gap-safe count-threshold event
  retention (OFFSET-499 delete; periodic byte trim), queued-only
  delivery claims.
- P8-4 reliability (branch `feat/phase8-p8-4-reliability`, base
  `0f75b0e`, commits `0526179`, `4055492` tests/hardening,
  `7cce357` review fixes): LeaseFence CAS everywhere the worker
  writes; cancelRequestedAt flow end-to-end; retry endpoint for
  dead-lettered runs; appendEvent tx timeout + P2028/P2034 retry.
  Review: CHANGES REQUIRED (H1 appendEvent TOCTOU, H2 saveReports
  fence race, M1–M6) → fix pass `7cce357` → confirmation APPROVE.
- P8-4 closed: PR #54 merged `cbe2400`; exact-head CI 12/12 +
  post-merge CI 6/6. PG post-append hardening: appendEvent retry on
  P2028/P2034, count-threshold retention; TOCTOU fences moved onto
  row locks (seq CAS, SELECT FOR UPDATE in saveReports /
  updateGitHubDelivery).
- P8-5 observability (branch `feat/phase8-p8-5-observability`, base
  `cbe2400`): new package @changeimpact/observability; pino 10.4.0,
  prom-client 15.1.3 added (lockfile updated). AuditEvent table
  migration `20261216110343_audit_retention`; API dual-sink audit
  for security-relevant events; `/metrics` on api+worker with
  optional CHANGEIMPACT_METRICS_TOKEN; worker daily retention job
  (CHANGEIMPACT_RETENTION_DRY_RUN=1 for dry-run); telemetry remains
  off (no external sink).
- P8-5 closed: PR #55 merged `25df59d`; exact-head CI 12/12. Review:
  CHANGES REQUIRED (F1–F12: worker/CLI audit dual-sink gaps, shallow
  redaction, correlation ids, readiness pinning, retention TOCTOU +
  in-band prune) → fix pass `e7cf377` → confirmation APPROVE.
- P8-6 containers (branch `feat/phase8-p8-6-containers`, base
  `25df59d`): Dockerfile targets api/worker/web/migrate; compose core
  + `github` profile; docs/SELF_HOSTING.md; local smoke green (4
  images built, healthy stack, /ready + worker /readyz ready, token
  bootstrap OK). Deviation: node:24.22-bookworm-slim instead of
  node:24-alpine (local Docker exec-format failure on the Alpine
  node image; pinned minor tag retained).
- P8-6 closed: PR #56 merged `00e4750`; exact-head CI 12/12 on `f21fade`;
  confirmation APPROVE; second confirmation raised 3 residuals → follow-up
  PR #57 merged `1d4cdc2` (worker tuning env shared with `worker-github`,
  core/GitHub-profile backup/restore commands, queue/egress docs; exact-head
  CI 12/12). Post-merge CI 6/6 on `1d4cdc2`; 6/6 on `00e4750` after rerunning
  one flaky Windows process-tree leg. Hardened smoke: 5 services healthy,
  api `/health`/`/ready`/`/metrics` 200, web `/login` 200, worker `/readyz`
  ready, BullMQ `scheduler` repeat jobs present.
- P8-7 packaging (branch `feat/phase8-p8-7-cli-packaging`, base `1d4cdc2`):
  MIT LICENSE; all packages + root 1.0.0; ten-package CLI closure
  un-privatized (server packages private); pack/verify/clean-room smoke
  scripts + CI clean-install matrix (Ubuntu/Windows/macOS); CLI README;
  single-binary SEA prototype evaluated and rejected (loses type edges and
  breaks Prisma dynamic path) → npm primary; docs/PACKAGING.md + Phase 8
  report + ADR A20.
- P8-7 closed: PR #58 merged `c7dac9d`; exact-head CI 18/18 on `f7d3f58`
  (after one Windows timeout rerun); confirmation APPROVE; post-merge CI 9/9.
  Fixes during review/CI: emitted tool-version constants bumped to 1.0.0 +
  goldens; POSIX npm bin symlink realpath guard; macOS clean-install skips
  unsupported Git analyze (ADR-030) while checking scan/Prisma; clean-install
  macOS leg uses `macos-15-intel` after arm64 runner acquisition failures.
- P8-8 closed: PR #59 merged `00b658e`; exact-head CI 20/20 on `d1931f5`;
  confirmation APPROVE; post-merge CI 10/10. Review rounds found and fixed:
  release.yml UTF-8 BOM, missing ci permissions, shell-interpolated dispatch
  tag, hardcoded tag/SBOM filename, live-npm SBOM resolution drift, temp-dir
  leak, duplicate-checksum bypass, locale-sensitive ordering, docs gaps
  (npm trusted-publisher 2-day expiry, staged-publish default, partial
  publish recovery). Release workflow manual dry-run on main
  (run 49956863205): build-release success, publish/github-release skipped.
- P8-9 closed: PR #60 merged `a883db8`; exact-head CI 20/20 on `7e6f4a7`;
  confirmation APPROVE; review/confirmation fixes (streaming backup/restore,
  realpath containment, Windows verbatim cmd quoting verified with spaced
  paths, staged artifact publish, previous-version drill, 8 PG tests,
  non-destructive Compose recipes with ownership/`--wait`, failed-restore
  cleanup docs). Local: actual CLI backup→restore e2e succeeded with spaced
  paths.
- P8-10 load gate/clean-install (branch `feat/phase8-p8-10-load-clean-install`,
  base `a883db8`): scripts/load/read-benchmark.mjs, CI load job (postgres:17
  service, 50 RPS × 20 s mixed reads, fresh 20-repo/300-run dataset, token
  rotation, p95<300ms/zero-error exit gate), docs/PERFORMANCE read-gate
  section, docs/CLEAN_INSTALL.md, ADR A23. Local Windows/Docker full run:
  p50 22.02 ms, p95 39.12 ms, p99 51.76 ms, 49.96 RPS, 0 errors.
- P8-10 closed: PR #61 merged `99eb4ba`; exact-head CI 22/22 on `bcfadaf`;
  confirmation APPROVE; post-merge CI 11/11. CI load job: seed 4,744.3 ms,
  p50 3.68 ms, p95 5.02 ms, p99 7.94 ms, mean 3.68, max 14.63, 50.04 RPS,
  0 errors (1000×200), acceptance passed. Review fixed token-count derivation,
  docs counts/schema/deps, dead code.
- P8-11 release (branch `release/v1.0.0`, base `99eb4ba`): README Phase 8
  implementation status/install/index, roadmap updated (implementation
  complete; release/tag pending), final report/assessment, ledger; tag
  v1.0.0 and GitHub Release verification are pending and will be appended
  after merge/tag execution.
- P8-11 closed: PR #62 merged `69b2e81`; exact-head CI 22/22 on `e3c5948`; confirmation APPROVE; tag `v1.0.0` pushed; release workflow `49985528305` success (`build-release`, `publish` with attestations and npm publish skipped, `github-release`); GitHub Release `485891791` with 14 assets; provenance attestations verified via API. Evidence PR #63 merged `e61b046` (exact-head CI 22/22 on `6bcc27b`; confirmation APPROVE; post-merge CI 11/11); this ledger-alignment PR closes Phase 8. No npm publication; external operator prerequisite only; no Phase 9 work.
- npm release-closure preflight (2026-12-17, commit pending): all 14 v1.0.0 GitHub Release assets re-downloaded and verified (`SHA256SUMS` 13/13; package verifier exit 0; `gh attestation verify` one verified attestation per asset for all 14 with signer workflow `release.yml`); public npm registry GETs returned HTTP 404 for all ten names; `npm whoami` need auth and `npm trust list` E401 for all ten; `npm trust` requires existing package + write access + 2FA (npm >=11.15.0), so no trusted publishers configured, no variable change, no workflow rerun, 0/10 published; tag/release unchanged. Three independent reviewers APPROVE; Low docs note (package-existence bootstrap prerequisite) fixed in this docs PR. Assessment: IMPLEMENTED - AWAITING OPERATOR npm SETUP.
- (entries appended per milestone with PR/merge/CI evidence)
