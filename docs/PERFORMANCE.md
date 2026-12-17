# Performance — ChangeImpact

Benchmarks are tracked, non-blocking measurements (roadmap Phase 3).
Reproduce with `pnpm bench:impact -- --files <N>` after `pnpm build`
(the script generates a synthetic layered repository — each file imports
the previous — changes the root file, and times a full
`runChangeAnalysis`: virtual blob scans, dual analyzer runs, symbol
mapping, and impact traversal).

## Impact benchmark (M3-4, measured 2026-12-12)

Host: Windows x64, Node v26.5.0 (local; CI uses Node 24), Git 2.55.0.windows.3.

| Files | Seconds | Findings | Partial |
| --- | ---: | ---: | --- |
| 200 | 3.34 | 8 | yes (depth-8 chain) |
| 1,000 | 8.02 | 8 | yes (depth-8 chain) |
| 5,000 | 20.84 | 8 | yes (depth-8 chain) |

Phase 3 acceptance targets: 1k files < 60 s (met: 8.02 s); 5k measured
and recorded (20.84 s; PRD target ≤ 180 s).

Phase 4 re-measure (2026-12-13, same host/methodology, now including
test discovery, bounded history, coverage-free mapping, and risk
computation; the chain repo has no test files, so discovery mostly
substring-skips and history is 2 commits — those paths are only lightly
exercised here):

| Files | Runs (seconds) | Median |
| --- | --- | ---: |
| 1,000 | 3.02, 2.83, 4.33 | 3.02 |
| 5,000 | 102.13 (single run; an earlier loaded-host run measured 41.23) | 102.13 |

Both remain within targets (1k < 60 s; 5k ≤ 180 s PRD), but single-run
variance on this shared host is large; treat the 5k figure as an
order-of-magnitude record, not a stable measurement.

Notes:

- Before batched blob retrieval (M3-4), the same 200-file run took
  61.54 s: virtually all of it was per-blob `cat-file` process spawns
  (~157 ms each on Windows). `GitRepository.readBlobContents` now streams
  contents through one `cat-file --batch` process per chunk, with
  OID/size/LF verification; the 200-file run dropped to 3.34 s.
- The chain shape means traversal correctly truncates at `maxDepth`
  (8): `partial: true` with 8 findings is expected, not a slowdown.
- Numbers are single-run local measurements, not CI gates; re-measure
  on CI hardware before quoting them as guarantees.

## Phase 5 AI stage (P5-6, measured 2026-12-14)

Local preparation costs only (no provider call; mock/loopback timing is
network-dominated and excluded). Fixture Repo E golden report
(17 findings), 200 iterations each, same host as above:

| Operation | ms/op |
| --- | --- |
| Payload build (`buildFindingPayload`, incl. parse + redaction + caps) | ~1.3 |
| Payload + prompt-message construction | ~0.9 (warm-JIT loop variance) |
| Deterministic fallback explanation | ~0.9 |

The AI stage is per-finding, not per-run: preparation adds ~1 ms to one
`explain` invocation and no AI functions or network calls to
`scan`/`changes`/`analyze` (the CLI module imports AI package metadata at
load, but deterministic paths never invoke it). Provider latency/cost is
bounded by the configured timeout and payload budget, never by retries
(none exist).

## Phase 6 — API/dashboard (local Windows, production builds)

Measured by the Playwright e2e suite (`apps/web/e2e`, local run 2026-12-15):

| Operation | Time |
| --- | --- |
| Full e2e suite (7 tests: unauthorized, seeded flow + axe ×4 pages, settings, start-analysis, Lighthouse) | 59.3 s total |
| Seeded dashboard flow (login → runs → summary → findings filter → detail → graph, axe each page) | 8.6 s |
| Start analysis via UI on a 2-commit fixture repo (submit → SSE live progress → completed → findings) | 9.3 s (test wall clock incl. browser/server overhead) |
| Lighthouse accessibility audit of `/login` (headless Chromium) | 17.5 s (test wall clock; score ≥ 0.95 gate) |

Server-side bounds (by construction, ADR-033): analyses run with bounded
concurrency (default 1, max 4); SSE logs retained per run (≤500 events /
256 KiB); findings/graph queries are cursor-paginated and capped
(≤200 findings/page, graph defaults 200 nodes / 400 edges, schema max
500/1000); request bodies capped at 1 MiB streamed. CI runs the same e2e
suite in the dedicated `e2e` workflow job.

## Phase 7 — GitHub webhook processing (local Windows, 2026-12-15)

Measured with in-process Fastify `inject` against the built API
(30 signed deliveries, durable inbox writes included):

| Operation | Time |
| --- | --- |
| Webhook acceptance (verify HMAC → parse → durable inbox persist → 202) | median 35.8 ms, p95 54.3 ms |
| Real PR analysis e2e (2-commit mirror, engine + publish) | ~15–25 s test wall clock (analysis-dominated; see engine numbers above) |

Per-PR GitHub API budget (by construction, ADR-034): 1 token mint
(cached ~55 min), 2 PR-head reads (pre/post analysis), 1 comment
list-or-get + 1 create/update, check list 1 + create/update 1 +
≤50-annotation batches. Retries are bounded and only for idempotent
operations; rate limits are honored via `Retry-After`/reset headers.
Inbox and report stores are file-backed with hard caps (10,000
deliveries, 30-day terminal retention prune).

## Phase 8 - PostgreSQL API read load gate (P8-10, ADR-035 R-J/A15)

Committed load script: `scripts/load/read-benchmark.mjs` (CI job `load`,
`ubuntu-latest`, Node 24, `postgres:17-alpine` service container). It requires
a fresh migrated database, seeds a deterministic dataset through
`PostgresServerStore`, starts the real Fastify API in-process over loopback
HTTP on an ephemeral port, and drives an open-loop mixed read workload at
50 RPS for 20 seconds (1000 requests). Reader tokens are rotated (16 by
default; derived from overridden RPS/duration so the API's 300
requests/minute/token rate limit stays enforced, never disabled). Acceptance:
error rate 0 and achieved p95 < 300 ms; the script exits non-zero otherwise.
CI enforces this gate on every push/PR.

**CI result** (`load` job run 154038187660 on P8-10 commit `7fa0ac4`,
`ubuntu-latest`, Node v24.22.3, Linux x64, `postgres:17-alpine` service,
seed time 4,744.3 ms): **p50 3.68 ms, p95 5.02 ms, p99 7.94 ms**, mean
3.68 ms, max 14.63 ms, achieved **50.04 RPS** (1000 requests in 19.98 s),
error rate **0** (1000 x HTTP 200), acceptance **passed** (p95 < 300 ms).
Both push and pull-request load checks passed on `7fa0ac4` (job durations
about 80 s each).

**Seeded dataset:** 20 repositories, 300 completed runs, 16 reader tokens,
17 findings and 21 evidence items per run, 52,562-byte impact report and
16,490-byte change report per run (all <= 1 MiB), 20,715,600 bytes (~19.8 MiB)
of report artifacts total.

**Workload mix:** runs list 20%, runs list (completed filter) 5%, run detail
15%, findings list 20%, finding detail 15%, evidence detail 5%, report JSON
5%, report Markdown 10%, report HTML 5%.

**Local secondary evidence** (Windows x64, Node v26.5.0, Docker Desktop
PostgreSQL 17, same workload): p50 **22.02 ms**, p95 **39.12 ms**, p99
**51.76 ms**, mean 23.91 ms, max 114.54 ms, achieved **49.96 RPS** (1000
requests in 20.02 s), error rate **0** (1000 x HTTP 200), acceptance passed.
The local seed took 511.8 s because this Docker Desktop data directory was
recovering with slow fsync; request latency was measured after seeding and
warm-up and CI is the authoritative environment. Per-endpoint local p95:
run detail 25.92 ms, evidence detail 33.48 ms, finding detail 34.19 ms,
report HTML 35.20 ms, runs list 35.13 ms, list completed 38.25 ms,
findings list 38.63 ms, report JSON 39.28 ms, report Markdown 51.76 ms.

The benchmark uses real HTTP over loopback to the Fastify app backed by the
PostgreSQL store and file artifacts. Response bodies are fully consumed before
latency is recorded; warm-up requests are excluded; error rate counts any
non-200 or transport failure.
