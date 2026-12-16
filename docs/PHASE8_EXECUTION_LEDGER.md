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
| Last verified task | Environment verified: Node v26.5.0 local (CI Node 24), pnpm 11.9.0, Docker daemon up (29.7.2), local PG17 (:55432) + Redis7 (:56379) containers running; tsc/lint clean at baseline |
| Uncommitted changes | P8-0 docs (this ledger, ADR-035, roadmap status) |
| Tests last run | Baseline `tsc -b` ✅, `eslint .` ✅ (full suite in CI per milestone) |
| Last passing commit | `e43793e` (Phase 7 final, all CI green) |
| Reviewer status | P8-0 pending |
| PR status | P8-0 pending |
| CI status | pending |
| Next exact action | Independent P8-0 design review → fix → PR → CI → merge → P8-1 |
| Known blockers | No npm ownership/trusted-publisher config (publication step may remain operator prerequisite); local Node 26 vs CI Node 24 (CI authoritative) |

## Milestone log

- P8-0 design: ADR-035 (storage interface, Prisma schema sketch,
  migration tool, outbox/BullMQ topology, worker claim/lease model,
  observability, Docker, packaging, supply-chain, backup/load plans).
  Versions verified 2026-12-16: prisma/@prisma/adapter-pg 7.10.1
  (8.x is RC-only), pg 8.23.1, bullmq 6.7.15, ioredis 5.11.1,
  pino 10.4.0, prom-client 15.1.3, cyclonedx-npm 7.0.1.
- (entries appended per milestone with PR/merge/CI evidence)
