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

Phase 4 re-measure (same host/methodology, now including test discovery,
bounded history, coverage-free mapping, and risk computation):
1,000 files 17.18 s; 5,000 files 41.23 s — both still within targets.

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
