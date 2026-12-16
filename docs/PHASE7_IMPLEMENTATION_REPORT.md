# Phase 7 implementation report — CLI polish + GitHub App integration (ADR-034)

## A. Executive summary

Phase 7 makes ChangeImpact usable as a CI gate and as a GitHub App PR
reviewer while preserving the standalone CLI and deterministic engine:
safe config discovery with static (never-executed) TypeScript parsing,
`changeimpact init`, include/exclude scope patterns with explicit
scope gaps, changed-only output projection, fail-closed `--fail-on`,
an offline `--no-network` guard, a pinned GitHub Actions example, and
a GitHub App integration (`integrations/github` + API webhook
endpoint) that verifies signed deliveries, durably inboxes them,
analyzes pinned base/head commits from a registered local mirror with
the shared engine, and publishes one updated PR comment and one
Check Run (with evidence-backed annotations) per PR head — the
intended convergence property, enforced by marker/`external_id`
upserts, persisted ids, and per-PR serialization (residual
duplicate-window caveats are listed in §N).

No live GitHub App was registered and no real credentials exist in
this repository; live installation and HTTPS delivery remain operator
prerequisites (see §N). No Phase 8 infrastructure (PostgreSQL, Redis,
BullMQ, Docker, publishing) was built.

## B. Repository state

- Starting point (verified): `main` = `origin/main` = `709bb19`
  (Phase 6 final merge, PR #42), clean tree, ancestry verified.
- Final: see §M/§O (filled at merge; this report lands with P7-5).

## C. Architecture decisions (ADR-034)

- **Config security (R-A/A8):** JSON strict-schema; TypeScript config
  statically extracted from an enumerated literal grammar via the TS
  parser only (no emit/import/eval), size/node caps, duplicate-key and
  dangerous-key rejection, `E_CONFIG_UNSUPPORTED` fail-closed.
- **Snapshot acquisition (R-H/A1):** Option A — registered local
  non-bare mirror + explicit GitHub-repo→registered-repo bindings in
  the server store; exact OID presence preflight in the mirror;
  operator-owned fetch duty incl. `refs/pull/*`. Options B (API tree
  reconstruction) and C (restricted git fetch) rejected/deferred with
  rationale recorded in ADR-034.
- **GitHub package (R-G):** `integrations/github` owns JWT, token
  manager, REST client, webhook verification, semantics, orchestrator,
  comment/annotation rendering, and publisher behind injected ports;
  `apps/api` is the composition root. No `apps/*` imports.
- **Auth/tokens (R-N):** RS256 App JWT; installation tokens narrowed
  by `repository_ids` + explicit permissions
  (`pull_requests:read`, `issues:write`, `checks:write`; no Contents);
  memory-only cache with refresh margin; contract-based validation.
- **Webhook (R-I/A4):** raw-body HMAC before parsing in an encapsulated
  route-scoped parser; global auth/depth hooks exempt the path; 202
  only after durable inbox persistence; per-IP webhook bucket.
- **Inbox (R-K/A7):** server-store delivery records with atomic
  delivery-id claim, held/waiting states, processing→queued recovery,
  30-day terminal prune, bounded in-process dispatcher.
- **Idempotency (R-J/A5):** layer 1 delivery-UUID dedupe (redelivery
  requeues retryable failures); layer 2 semantic key
  `sha256(installation|repo|pr|head|base|configDigest)` used verbatim
  as the Phase 6 run idempotency/request hashes; publication converges
  via marker/`external_id` lookups, persisted ids, per-PR publish
  mutex, and annotation-send progress.
- **Comments/checks (R-M/A11):** one marker comment
  (`<!-- changeimpact:pr:<repoId>:<prNumber> -->`, bot-authored only),
  one Check Run per semantic identity (`external_id`), annotations
  only inside proven diff hunks, ≤50/request with resume persistence.
- **Timestamps (R-O):** no signed timestamp exists in GitHub's
  contract; SECURITY T9 amended — replay bound is signature +
  dedupe + semantic idempotency + head recheck.

## D. CLI production polish (P7-1)

Config discovery (`.json` wins over `.ts`, repo-root scoped),
precedence defaults < file < env (`CHANGEIMPACT_FAIL_ON`,
`CHANGEIMPACT_NO_NETWORK` only, fail-fast invalid) < flags; `init`
(JSON default, `--ts`, `--force`, preflight-before-write, SHA-validated
`--github-actions` pin); `--include/--exclude` with counted
`scope-excluded` gaps and partial propagation; `--changed-only` as
text/md projection over the full analysis (JSON untouched);
`--fail-on` fails closed on partial/unassessed results;
`--no-network` in-process guard (fetch + http/https) with an explicit
pre-provider check for `explain --allow-ai`. Direct `typescript@6.0.3`
+ `zod` pinned in `apps/cli`.

## E. GitHub App implementation (P7-2)

JWT (RS256, iat−60 s, exp+9 min, cryptographically verified in tests);
installation tokens (narrowed permissions, cache + inflight dedupe +
generation-safe clear, 401→auth-failed / 403→suspended heuristic,
streaming-capped responses); REST client (fixed
`https://api.github.com`, `X-GitHub-Api-Version: 2022-11-28` pinned
2026-12-15, timeouts, streamed caps, primary/secondary rate-limit
classification, retries only for caller-marked idempotent ops);
PR/check/comment endpoints used: pulls read (metadata + head/base
rechecks), check-runs list/create/update, issue-comments
list/get/create/update. No Contents permission under Option A.

## F. Webhook security (P7-2/P7-3)

Raw-body HMAC-SHA256 verified before parsing (constant-time, strict
format, media-type enforced, 1 MiB cap → 413); delivery UUID +
event/action allowlists (`opened|reopened|synchronize|ready_for_review`;
drafts held); durable inbox before 202 (duplicates acknowledged
without new work; retryable failures requeue on redelivery);
restart recovery (`processing→queued`, attempts capped, 30-day prune);
webhook mode exists only when the operator secret is configured —
loopback bind unchanged, TLS termination is the operator's reverse
proxy, no forwarded-header trust.

## G. PR analysis (P7-3)

Binding resolution (workspace-scoped, fail-unsupported when absent);
exact OID preflight in the mirror via git-intel typed codes;
AnalysisService `submit()` seam (atomic idempotent claim, awaitable
completion, interrupted-run retry derivation for commit-pinned
inputs, scanConfig plumbing); orchestrator with pre/post head+base
rechecks (stale → `superseded`, never overwritten); waiting-for-mirror
backoff spanning ~22.5 h before unsupported/neutral; gate follows the
persisted-at-acceptance effective config (operator env only — repo
config can never weaken server policy).

## H. PR comment and Check Run (P7-4)

One bot marker comment updated in place (persisted id first, then
bot-filtered list search; human marker quotes cannot hijack);
Markdown escaping (backticks/HTML/pipes/controls/newlines), bounded
top findings with risk bands/test recommendations/gaps/coverage/gate
line, ≤65k chars, dashboard link only from operator HTTPS base URL.
Check Run `ChangeImpact` with `external_id` = semantic key; completion
conclusions follow §C gate semantics (incomplete → neutral, never
success); annotations only inside proven diff hunks (≤50/request,
resume-persisted progress, truncation reported via unannotated count).

## I. Fixture Repo F (P7-5)

`fixtures/fixture-f/`: 13 recorded payloads + `expected-outcomes.json`
(17 cases: opened/reopened/synchronize/ready, draft held, closed/
converted/edited/push ignored, malformed, missing installation,
deleted-fork head, duplicate delivery, invalid/missing signature,
missing delivery header) with ADR-derived expectations independent of
the implementation. `apps/api/test/github-fixture-f.test.ts` executes
the corpus against the real API. Full-flow scenarios (real mirror
analysis, comment/check publication, new-head update, missing-commit
waiting→unsupported, draft→ready) live in
`apps/api/test/github-pr-analysis.test.ts` with a fake GitHub API.

## J. Testing evidence

Local (this machine, Windows) + CI (4-leg Git matrix + `e2e` job) at
each milestone's final head: build/typecheck/lint clean; full suites
green in CI (exact-SHA, see §M). Notable local counts: baseline at
`709bb19` 808 passed / 1 known load-flake / 9 skipped; P7-1 targeted
CLI suites 36+ tests; P7-2 package+store+API suites 30 tests; P7-3
integration 3/3 real-mirror scenarios; P7-4 publisher+renderer unit
suites + integration publication assertions; P7-5 corpus 17/17 cases.
Known load-sensitive flakes (process-tree timing, git launch under
parallel load) recur across phases, pass isolated and on CI rerun,
and were never hidden by weakening assertions.

## K. Security review

Per-milestone independent reviews (fresh-context subagents) closed:
P7-0 design HIGHs (mirror freshness/refspec, server-config source,
AnalysisService seam) via ADR-034 amendments A1–A12; P7-1 MEDIUMs
(scope-gap cap bypass, RangeError typing, init preflight, hook
scoping); P7-2 HIGH (inbox file-size bricking incl. boot path),
403 misclassification, null-body crash, media-type enforcement;
P7-3 HIGHs (submit lost-wakeup, claim race), held-record leak,
waiting window, retry bounds, persisted-config governance; P7-4
(failed-delivery sweep, publish mutex, bot-author filter, annotation
replay safety). Whole-phase final review in P7-5: see §M (no
CRITICAL/HIGH at phase gate; LOW residuals in §N).

## L. Performance

Webhook acceptance (verify+parse+durable persist) median 35.8 ms /
p95 54.3 ms in-process (n=30, local). Analysis time is engine-bound
(Phase 3/4 numbers in `docs/PERFORMANCE.md`); publication is a handful
of bounded API calls per PR (token cached, 2 PR reads, comment
list-search bounded at 30 pages on first publish/recovery only,
check upserts with ≤50-annotation batches).
All queues/caps are hard bounds (inbox 10k records/16 MiB file cap,
30-day prune, maxConcurrent analyses, publish attempts ≤5 with
backoff, waiting window ~22.5 h).

## M. Release evidence

| Milestone | Branch | Head SHA | PR | Review | Merge | Post-merge CI |
| --- | --- | --- | --- | --- | --- | --- |
| P7-0 design | `feat/phase7-p7-0-design` | `5df0947` | #43 | APPROVE | `236ee22` | 5/5 (after flake rerun) |
| P7-1 CLI polish | `feat/phase7-p7-1-cli-polish` | `3d248db` | #44 | APPROVE | `71a3838` | 5/5 |
| P7-2 GitHub App | `feat/phase7-p7-2-github-app` | `35b4f4a` | #45 | APPROVE | `90a044c` | 5/5 |
| P7-3 PR analysis | `feat/phase7-p7-3-pr-analysis` | `34f216a` | #46 | APPROVE | `7a4a155` | 5/5 |
| P7-4 publication | `feat/phase7-p7-4-pr-publication` | `46337ed` | #47 | APPROVE | `1df03aa` | 5/5 |
| P7-5 fixture/closure | `feat/phase7-p7-5-fixture-closure` | `ddc8c2c` | #48 | APPROVE (whole-phase, parts A+B) | `66b62fd` | 5/5 |

Exact-SHA CI per PR: 10/10 (4-leg matrix ×2 + e2e ×2) at final heads.

## N. Known limitations

- **Live App not registered:** no real GitHub App, installation, or
  webhook delivery was created or verified; all GitHub traffic in
  tests is mocked/fixture-based. Operator setup: `docs/github-app.md`.
- **External HTTPS endpoint** must be fronted by the operator's TLS
  reverse proxy; loopback bind is unchanged and Docker remains Phase 8.
- **Fork source:** heads must exist in the operator's mirror (pull-refs
  fetch spec); private/deleted/unfetched forks finish unsupported/neutral.
- **GitHub API limits:** comment search bounds (30 pages), check list
  bounds (3 pages), annotation append semantics on replay (one-batch
  residual duplication window), rate-limit patience windows.
- **File-backed store:** single-process only; inbox/runs trust local
  disk; no-downgrade note in `docs/github-app.md` (additive fields
  under store version 1 are unreadable by pre-P7-3 binaries).
- **Deferred:** Phase 8 (PostgreSQL/Prisma/Redis/BullMQ/multi-tenant/
  Docker/publishing/OTel), GitHub Enterprise, API tree/blob snapshot
  acquisition (Option B), restricted git fetch (Option C).
- **Residual LOWs:** publish give-up taxonomy edges, check/comment
  deletion races (recover via list fallthrough), held-record
  supersede semantics for repeated draft pushes (bounded by
  supersede-on-acceptance), Lighthouse scope from Phase 6 unchanged.

## O. Final repository state

- Local `main` fast-forwarded to `66b62fd` (P7-5 merge), then to this
  fill-in commit's merge; `origin/main` verified by ancestry checks at
  every milestone (P7-4 post-merge `1df03aa`: 5/5 green; P7-5 merge
  `66b62fd`: 5/5 green).
- Working tree clean at completion; milestone branches remain on the
  remote as historical records (never reused as bases).

## P. Final assessment

**APPROVED AND MERGED — PHASE 7 COMPLETE**

All required implementation, security, testing, review, CI, merge and
post-merge gates passed for P7-0…P7-5 (§M). The whole-phase security
review (split into two fresh-context passes after harness statement
failures) returned APPROVE on both halves with only LOW residuals,
all fixed or documented in §N.
