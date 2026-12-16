# GitHub App integration guide (Phase 7)

ChangeImpact can act as a GitHub App: a signed `pull_request` webhook
triggers deterministic analysis of the exact base/head commits in a
locally registered mirror, publishing one updated PR comment and one
Check Run (ADR-034). This guide covers operator setup. Automated tests
use mocks and fixtures only — registering a real App is an operator
action, never performed by this repository's test suite.

## 1. Create the GitHub App (operator action)

In the target organization/account (Settings → Developer settings →
GitHub Apps → New GitHub App):

- **Webhook**: active, URL `https://<your-host>/v1/github/webhook`,
  content type `application/json`, secret set (store it only in the
  server's environment, below).
- **Events subscribed**: `Pull requests` only.
- **Repository permissions** (least privilege, R-N):

  | Permission | Access | Why |
  | --- | --- | --- |
  | Metadata | Read (implicit) | App/installation identity |
  | Pull requests | Read | PR metadata + head recheck before publishing |
  | Issues | Write | The single idempotent PR comment |
  | Checks | Write | Check Runs + annotations |

  No Contents, Actions, Workflows, Administration, or Secrets
  permissions. Snapshot acquisition uses the local mirror (below) —
  the App never reads repository trees through the API in Phase 7.

- Install the App on the target repositories. Note the numeric
  **App ID** and **installation ID(s)** from the installation URL.

## 2. Server environment (webhook deployment mode)

Webhook mode is **off by default** and enables only when
`CHANGEIMPACT_GITHUB_WEBHOOK_SECRET` is set (fail-fast if App
credentials are then missing/invalid):

```bash
CHANGEIMPACT_GITHUB_WEBHOOK_SECRET=<secret>
CHANGEIMPACT_GITHUB_APP_ID=<numeric app id>
# exactly one key source (outside the repository):
CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY=<PEM with \n escapes>
# or
CHANGEIMPACT_GITHUB_APP_PRIVATE_KEY_PATH=/path/outside/repo/key.pem
# optional policy:
CHANGEIMPACT_GITHUB_FAIL_ON=high                     # low|medium|high|critical (default high)
CHANGEIMPACT_GITHUB_PR_COMMENT_MAX_FINDINGS=10       # 1..50
CHANGEIMPACT_PUBLIC_BASE_URL=https://dashboard.example.com  # HTTPS non-loopback, for report links
# optional scan-cap overrides (validated, defaults otherwise):
# CHANGEIMPACT_GITHUB_SCAN_MAX_FILES=20000  (also _DIRECTORIES/_ENTRIES/_FILE_BYTES/_TOTAL_BYTES/_DEPTH/_GAPS)
```

The API bind remains loopback by default. For real deliveries, front
it with your own TLS-terminating reverse proxy that forwards
`POST /v1/github/webhook` (with `X-GitHub-*` headers untouched) to the
loopback API. The server trusts no forwarded headers; request IPs are
socket IPs. Docker/Compose deployment is Phase 8.

## 3. Register the mirror and bind it

The server analyzes a **local mirror clone** — it never fetches from
the network in Phase 7. Setup:

```bash
git clone https://github.com/<owner>/<repo>.git /srv/mirrors/<repo>
cd /srv/mirrors/<repo>
git remote add bound https://github.com/<owner>/<repo>.git  # origin is fine too
git fetch --prune origin '+refs/pull/*:refs/pull/*' '+refs/heads/*:refs/remotes/origin/*'
```

- Keep the mirror **non-bare** (registration requires a `.git` layout).
- Refresh it on a schedule (e.g. cron every few minutes). Fork-PR heads
  are reachable only through `refs/pull/<n>/head` in the base repo —
  without the pull-refs fetch spec their commits simply will not exist
  locally and deliveries wait in `waiting-for-mirror` (bounded retries,
  then a neutral check explains the outcome).
- Register the mirror with an admin token:
  `POST /v1/repositories {"path":"/srv/mirrors/<repo>"}`.
- Bind GitHub repo → registered repo (admin scope):
  `POST /v1/github/bindings {"githubRepositoryId":<numeric id>,"apiRepositoryId":"<uuid>"}`.
  Manage with `GET`/`DELETE /v1/github/bindings[/<githubRepositoryId>]`.

Repository configuration files inside the PR/mirror never influence
server-side gating: fail-on threshold, scan bounds, and comment size
come only from the operator environment above (ADR-034 A2).

## 4. What happens on a delivery

1. `POST /v1/github/webhook` verifies `X-Hub-Signature-256`
   (HMAC-SHA256 over the exact raw bytes, constant-time) **before**
   parsing; invalid → 401 with no body logging.
2. Delivery/envelope headers are validated; only `pull_request`
   actions `opened`, `reopened`, `synchronize`, `ready_for_review`
   are actionable (drafts are held).
3. The normalized event is persisted to the durable inbox
   (`202` only after durable acceptance; duplicate delivery IDs are
   acknowledged without new work).
4. A bounded in-process dispatcher resolves the binding, obtains a
   repository-narrowed installation token (memory-only cache), runs
   the deterministic engine on the pinned base/head SHAs in the
   mirror, then upserts one PR comment and one Check Run.
   Re-deliveries and retries converge on the same comment/check via
   the marker/`external_id` lookups; a moved head supersedes stale
   results instead of overwriting newer ones.

Conclusions: complete + below threshold → `success`; threshold met →
`failure`; incomplete/unsupported/missing mirror data → `neutral`
with the reason in the check output. The standalone CLI gate
(`changeimpact analyze --fail-on`) remains fully independent of this
server (see `docs/cli-configuration.md`).

Processing is performed by a bounded in-process dispatcher started
with the API: it claims queued deliveries, rechecks the PR head
before and after analysis (a moved head supersedes stale results
instead of overwriting newer ones), and analyzes the exact pinned
base/head SHAs in the mirror through the same run lifecycle as the
dashboard/API (semantic idempotency reuses one run per unchanged
head+config). Deliveries whose commits are not yet in the mirror wait
with bounded backoff (`waiting-for-mirror`) before finishing as
unsupported. Draft PRs are held without analysis until
`ready_for_review`.

> **Upgrade/downgrade note:** inbox and binding files written by the
> Phase 7 server use additive fields under store version 1. A pre-Phase-7
> binary will fail closed (`STORE_CORRUPT`) reading them — drain the
> inbox or keep the newer binary when rolling back.

## 5. Troubleshooting

- **404 on the webhook path**: webhook mode is off — set
  `CHANGEIMPACT_GITHUB_WEBHOOK_SECRET` (+ App credentials) and restart.
- **401s in the server log**: GitHub webhook secret mismatch (App
  settings vs env). Signatures are over raw bytes; any proxy
  re-encoding the body breaks verification.
- **Checks stuck neutral / "waiting for mirror"**: the mirror lacks
  the commits — run the fetch spec above (including pull refs for
  forks) and confirm the binding points at this mirror.
- **No comment appears**: confirm the installation token permissions
  (Issues write) and that exactly one marker comment is being updated
  (`<!-- changeimpact:pr:<repoId>:<prNumber> -->`).
