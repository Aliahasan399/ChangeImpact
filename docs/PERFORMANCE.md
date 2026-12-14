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
