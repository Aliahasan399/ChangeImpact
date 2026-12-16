# Phase 8 execution ledger

Updated at every verified checkpoint (Part 20 recovery protocol).
On any harness interruption: check `git status`/HEAD first, verify
actual process/CI state, resume from the last verified checkpoint —
never assume a command succeeded or failed.

| Field | Value |
| --- | --- |
| Phase | 8 — Production hardening, PostgreSQL, workers, supply chain, v1 |
| Starting commit | `e43793e` (verified = origin/main at P8-0 start) |
| Current milestone | P8-7 CLI npm packaging + single-binary evaluation |
| Current branch | `feat/phase8-p8-7-cli-packaging` |
| Base commit | `1d4cdc2` (P8-6 follow-up merge; exact-head CI 12/12; post-merge CI 6/6) |
| Last verified task | P8-7 implementation + review/CI fixes: tool-version constants 1.0.0 + goldens + report assertion; POSIX bin symlink guard; smoke arg/cleanup; macOS clean-install skips unsupported Git analyze (scan/Prisma runtime still verified; Windows/Linux run analyze); clean-install macOS leg switched to `macos-15-intel` after arm64 runner acquisition failures; docs/README updated |
| Uncommitted changes | P8-7 runner-availability + docs count follow-up (this commit) |
| Tests last run | P8-7 `c96de94`: CI 14/18 (4 Unix clean-install symlink failures). `c2eeb68`: report test assertion + macOS analyze failures; Linux clean-install passed. `ac09564`: 17/18 green (all test/Windows/Linux/e2e/postgres/Windows+Linux clean-install); macos arm64 job cancelled before acquisition twice (infra capacity). Local: report 27 + packaging 5 = 32 passed; fixture-c/d/e + repo-intel scan + packaging 30 passed +1 skipped; CLI+closure 17 passed; engine 123 passed + 1 flaky timeout (passed isolated 8/8); lint/typecheck clean; node --check scripts; pack 10 tarballs (362,883 B), verify + local smoke green |
| Last passing commit | `1d4cdc2` (P8-6 follow-up merge; CI 12/12 + post-merge 6/6) |
| Reviewer status | P8-7 first review CHANGES REQUIRED → fixes → confirmation APPROVE on `ac09564` (one Low doc count fixed in this commit) |
| PR status | #58 open |
| CI status | `ac09564` 17/18 green; macos arm64 runner never acquired; `macos-15-intel` follow-up commit CI pending |
| Next exact action | Push `macos-15-intel` follow-up → exact-head 18-check CI green → merge → P8-8 |
| Known blockers | npm `@changeimpact` scope ownership/trusted-publisher config unavailable (no publication attempted); local Node 26 vs CI Node 24 (CI authoritative) |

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
- (entries appended per milestone with PR/merge/CI evidence)
