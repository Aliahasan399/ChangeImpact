# Phase 8 execution ledger

Updated at every verified checkpoint (Part 20 recovery protocol).
On any harness interruption: check `git status`/HEAD first, verify
actual process/CI state, resume from the last verified checkpoint —
never assume a command succeeded or failed.

| Field | Value |
| --- | --- |
| Phase | 8 — Production hardening, PostgreSQL, workers, supply chain, v1 |
| Starting commit | `e43793e` (verified = origin/main at P8-0 start) |
| Current milestone | P8-0 design |
| Current branch | `feat/phase8-p8-0-production-design` |
| Base commit | `e43793e` |
| Last verified task | P8-0 design review completed; ADR-035 A1–A15 amendments confirmed, residuals R1–R5 closed by A16 in this commit |
| Uncommitted changes | none after this commit |
| Tests last run | Baseline `tsc -b` ✅, `eslint .` ✅; full local suite under load: 868 passed / 15 failed / 9 skipped, with failures isolated to heavy engine/Git/API files — isolated reruns passed engine+git-intel 63/63 and API lifecycle/PR-analysis 8/8 (no test weakened) |
| Last passing commit | `e43793e` (Phase 7 final, all CI green); P8-0 `d7f7884` CI 10/10 green |
| Reviewer status | Independent review: CHANGES REQUIRED → A1–A15 → confirmation APPROVE WITH FINDINGS → A16 closes R1–R5 |
| PR status | #50 open (`feat/phase8-p8-0-production-design` → `main`) |
| CI status | pending for final P8-0 head |
| Next exact action | Push A16 commit → verify exact-head CI → confirmation pass → merge PR #50 → post-merge verify → P8-1 |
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
- (entries appended per milestone with PR/merge/CI evidence)
