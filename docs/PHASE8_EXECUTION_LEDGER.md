# Phase 8 execution ledger

Updated at every verified checkpoint (Part 20 recovery protocol).
On any harness interruption: check `git status`/HEAD first, verify
actual process/CI state, resume from the last verified checkpoint —
never assume a command succeeded or failed.

| Field | Value |
| --- | --- |
| Phase | 8 — Production hardening, PostgreSQL, workers, supply chain, v1 |
| Starting commit | `e43793e` (verified = origin/main at P8-0 start) |
| Current milestone | P8-1 PostgreSQL persistence |
| Current branch | `feat/phase8-p8-1-postgres-store` |
| Base commit | `0a3b7a4` (P8-0 merge, post-merge CI 5/5 green) |
| Last verified task | P8-1 implemented: ServerStore/TokenAdminStore/ArtifactStore interfaces + file-adapter claims/pagination; @changeimpact/postgres-store (Prisma 7.10.1, adapter-pg, init migration); API env selection + listRunsPage endpoint; CLI Postgres token bootstrap; CI postgres job. Local disposable PG17 (../ci db, migrate dev applied) |
| Uncommitted changes | ledger + vitest config alias/coverage exclude (this commit) |
| Tests last run | server-store 32/32 ✅; postgres-store + CLI PG bootstrap 14/14 ✅ (local PG17); API full suite + CLI file tokens 60/60 ✅; storage-config+query 13/13 ✅; frozen-lockfile install ✅ |
| Last passing commit | `0a3b7a4` (P8-0 merge; post-merge CI 5/5) |
| Reviewer status | P8-1 pending |
| PR status | P8-1 pending |
| CI status | pending |
| Next exact action | Full build/typecheck/lint → independent review → fix CRITICAL/HIGH → PR → exact-SHA CI incl. postgres job → merge → P8-2 |
| Known blockers | No npm ownership/trusted-publisher config (publication step may remain operator prerequisite); local Node 26 vs CI Node 24 (CI authoritative) |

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
- (entries appended per milestone with PR/merge/CI evidence)
