# Security Architecture — ChangeImpact

Status: Phase 0 baseline  
Scope: CLI, engine, server mode, GitHub integration, optional AI

## 1. Security objectives

1. **Repository content is untrusted data.** Analyzing a repository must never execute its code, scripts, hooks, package managers, tests, or external diff drivers.
2. **Source code stays local by default.** Deterministic mode makes no network calls.
3. **AI is explicit, scoped, and revocable.** No source is sent without per-repository consent and a visible payload preview/allowlist.
4. **Findings cannot be forged.** Evidence IDs, spans, and hashes are produced by the analyzer; AI cannot add or mutate them.
5. **Server mode isolates tenants and paths.** Authenticated callers can only analyze registered repositories.
6. **Supply chain is pinned and auditable.** Lockfile, exact versions, provenance, and dependency review.

## 2. Threat model

| # | Threat | Asset | Vector | Impact | Primary controls |
| --- | --- | --- | --- | --- | --- |
| T1 | Arbitrary code execution via Git config | Developer/CI host | `.git/config` `diff.external`, `textconv`, hooks, pager | RCE | Harden every Git invocation; disable ext-diff/textconv/hooks; sanitized env |
| T2 | Path traversal / symlink escape | Filesystem outside repo | Crafted paths, symlinks, junction points | Read arbitrary files | realpath validation, no symlink following, root containment check |
| T3 | Resource exhaustion | Host/CI | Huge files, deep graphs, pathological ASTs | OOM/DoS | File/size/node/time caps; cancellation; typed limit errors |
| T4 | Secret leakage into reports/logs | Credentials in repo | `.env`, keys in source, absolute paths | Credential exposure | Default excludes, redaction, snippet disabled, path normalization, log filters |
| T5 | Prompt injection via source comments | AI provider / user | Malicious instructions in code | Misleading explanation | AI sees only evidence/redacted snippets; system prompt precedence; output validation; no tool access |
| T6 | AI data exfiltration | Private source | Oversized payload, provider retention | IP loss | Off by default, consent, allowlist, size caps, local provider option, no raw prompts stored |
| T7 | Unauthorized API access | Server data | Missing/weak auth, path injection | Data disclosure | Bearer auth, registered paths only, scopes, rate limits |
| T8 | Cross-tenant access | Tenant data | IDOR in run/report endpoints | Data disclosure | Workspace scoping on every query; UUIDs + authorization checks |
| T9 | GitHub webhook forgery | PR/report integrity | Unsigned/replayed webhooks | Spoofed comments | HMAC-SHA256 over raw body (constant-time); delivery-ID dedupe suppresses same-delivery repeats only (not HMAC-covered), semantic PR/head idempotency + head recheck bound replay; no signed timestamp exists in GitHub's contract (ADR-034) |
| T10 | Malicious dependency | Build/run | Compromised npm package | Supply chain RCE | Lockfile, `pnpm audit`, Dependabot, no postinstall scripts in CI, provenance |
| T11 | Report tampering | Decision integrity | Edited JSON | Wrong decisions | Content hash, schema validation, report signature (later) |
| T12 | Log injection | Logs/SIEM | Newlines/control chars in paths | Forged log entries | Structured JSON logging, sanitize control chars |

Out of scope for MVP: malicious kernel/driver, compromised host OS, physical access, side-channel attacks, malicious TypeScript compiler itself.

## 3. Trust boundaries

```
[ untrusted repository ] --(read-only parsing)--> [ engine ]
[ untrusted diff/config ] --(sanitized git)-----> [ git-intel ]
[ engine output ] --(validated schema)----------> [ report ]
[ report/evidence ] --(consent + redaction)-----> [ AI provider ]
[ internet ] --(auth + HMAC)--------------------> [ API / GitHub App ]
```

Crossing a boundary requires validation and an explicit policy check.

## 4. Git hardening (critical)

All Git access goes through one runner in `@changeimpact/git-intel` (ADR-024). argv is built in three distinct layers; options are not applied indiscriminately.

### 4.1 Global options — every invocation

```
-c core.hooksPath=
-c core.pager=
-c pager.diff=false
-c core.fsmonitor=false
--no-pager
--no-optional-locks
```

### 4.2 Environment sanitization — separate from argv

Forced: `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`.\
Unset: `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG`, `GIT_CONFIG_COUNT`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_TRACE*`.\
Sandbox `HOME` and `XDG_CONFIG_HOME`.

### 4.3 Subcommand-specific options

| Subcommand | Permitted options |
| --- | --- |
| `rev-parse` | `--verify`, `--end-of-options`, `--show-object-format` |
| `cat-file` | explicit blob read; no diff flags; Stage 3 preflight (ADR-030 §11): `--batch-check` with streamed 41-byte `<oid>` queries, `<40hex> <type> <size>` / `<40hex> missing` responses, stream cap `min(16 MiB, maxOutputBytes)` |
| `ls-tree` | `-r -z --long <tree>` |
| `diff` | `-c diff.renameLimit=1000`, `--raw -z`, `--no-color`, `--no-ext-diff`, `--no-textconv`, `--no-abbrev`, `--ignore-submodules=none`, `-M<n>%`, optional `-C<n>%`, full OIDs, `--`; no `--exit-code`, no `--find-copies-harder` |
| `diff-pairs` | `-c core.quotePath=true`, `-c diff.external=`, `-z`, `--unified=0`, `--diff-algorithm=myers`, `--inter-hunk-context=0`, `--no-indent-heuristic`, `--no-color`, `--no-ext-diff`, `--no-textconv`, `--ignore-submodules=none` (Stage 3, ADR-030 §4; stdin-fed record spans, no revision arguments; `-c diff.external=` is part of the ADR-030 §4 hardened prefix for this invocation only) |
| `status` | `--porcelain=v1 -z --untracked-files=all\|no`, legacy 4-arg shape for `readStatus()`; Stage 2 shape adds `--no-renames --ignore-submodules=none` |
| `merge-base` | `--all <oid> <oid>` only; no single-base invocation is allowlisted |
| `for-each-ref` | `--format=<safe>` |
| `version` | none; Stage 3 probe (ADR-030 §6): `--build-options` |

`--no-ext-diff` and `--no-textconv` are authoritative for `diff` only; empty config overrides are defense in depth.

### 4.4 Invocation and input rules

- Argument arrays only; never `exec`, shell strings, or template-built commands.
- Allowlisted read-only subcommands only. Never `checkout`, `switch`, `reset`, `clean`, `stash`, `apply`, `am`, `rebase`, `pull`, `fetch`, `submodule update`, or `config` writes.
- Refs validated before argv and resolved with `--end-of-options`; reject leading `-`, control characters, whitespace, `..`, `@{`, `:`, `\`, and glob metacharacters unless explicit OIDs.
- Pathspecs only after `--`; use validated `RawPath` bytes (ADR-027).
- Detect object format; SHA-256 repositories are rejected with `E_GIT_UNSUPPORTED` (Stage 3 mechanism per ADR-030 §3: `rev-parse --show-object-format` at open, before any parsing; format is not hashed into identity).
- Timeouts, stdout/stderr caps, cancellation with process termination, typed errors (`E_GIT_TIMEOUT`, `E_GIT`, `E_GIT_UNSUPPORTED`, `E_LIMIT_EXCEEDED`).
- Exact argv assertions in tests prevent option leakage between subcommands.
- Stage 3 executable/ABI validation (ADR-030 §6): the stored absolute `realpath` of the Git executable is probed once with `version --build-options` through the sanitized seam; exactly one canonical `sizeof-long:` and one `sizeof-size_t:` are required, platform floors are enforced per ADR-030 §2, and metadata failures fail with `E_GIT_UNSUPPORTED`. The same stored path is used for the probe and every spawn; the probe cache key is `(realpath, SHA-256(probe stdout))`.
- Stage 3 bounded stdin (ADR-030 §7): patch spans are streamed as `AsyncIterable<Uint8Array>` in ≤64 KiB writes honoring backpressure, with exact byte accounting; stdin must finish with rc 0. Incomplete stdin, EPIPE, or early exit follow the existing settlement precedence (overflow over timeout preserved) as `E_GIT`. No production feed concatenation.
- Stage 3 size preflight (ADR-030 §11): object sizes are parsed as `BigInt` under the canonical grammar `^(0|[1-9][0-9]{0,19})$` (≤2⁶⁴−1) and are never converted to `Number` before range validation; a missing or non-blob required object fails with `E_GIT_UNSUPPORTED`, malformed protocol with `E_GIT`.
- Stage 2 adds exact allowlist shapes only; `runWithAllowedExits()` is restricted to `merge-base --all` with exit codes 0 and 1. Spawn `ENOENT`, timeouts, output-cap overflow and unexpected exits keep their distinct typed errors.
- Raw path identity (`rawPathFromBytes()`) applies no filesystem/materialization checks; invalid-UTF-8 and Windows-invalid Git names remain records, never shell fragments or decoded identity strings. `readTree()` uses byte-preserving identity internally; filesystem eligibility remains in `validatePathspec()`/`encodeRawPath()`.
- `validatePathspec()` rejects drive-relative prefixes (`C:relative`), absolute-looking paths, UNC/device prefixes, traversal, NUL, over-long inputs, and Windows device-name base names in every path segment.
- `assertGitExecutable()` and `GitRunner.run()` share hardened process-tree termination. `assertGitExecutable()` additionally bounds the version probe (4 KiB output cap). For both, settlement of the returned promise is bounded even if the child never emits `close` (for example, an escaped descendant retaining stdout/stderr): a force-settle timer resolves the promise with the pending timeout/overflow error after a bounded grace period. Bounded settlement does not prove every descendant was terminated; it guarantees the caller is never left waiting on `close` indefinitely. Timeout and output-overflow precedence is unchanged, and `E_GIT_TIMEOUT`/`E_LIMIT_EXCEEDED` keep their meanings.
- Gitlink records (mode `160000`) never reach blob-read APIs and never cause entry into a nested repository. `--ignore-submodules=none` prevents config from hiding submodule changes.
- For `WORKING_TREE`, hash files before and after Git commands; retry once, then fail `E_GIT_WORKTREE_CHANGED` to avoid mixed state.
- Git commands read repository state only; no writes occur.
- Stage 3 commit-to-commit patches are retrieved with `diff-pairs` over retained Stage 2 record spans fed on stdin (ADR-030 §§4, 7, 21, 24, 28); fed records map bijectively to sections and every serializer/grammar mismatch fails closed with `E_GIT` and no partial changeset. Combined stdout+stderr is bounded by `min(maxPatchBytes, maxOutputBytes)`. Working-tree patch capture remains Stage 5 (ADR-030 §29).
- Git platform floors are declared in ADR-030 §2: Windows Git ≥2.55.0 with `sizeof-size_t==8` and `sizeof-long∈{4,8}`; Linux Git ≥2.50.0 with both ==8; other platforms are unsupported for Stage 3 v1 and 32-bit builds are rejected via ABI fields. Oldest-version CI verification of this matrix is a Gate C duty (ADR-030 §29); the policy itself is in force by this ADR.

## 5. Filesystem and path safety

- Canonicalize with `fs.realpath` and case-normalize on Windows.
- Reject any resolved path not inside the canonical repository root (prefix check with separator, not string `startsWith`).
- Do not follow directory symlinks/junctions during scans; skip and record a gap.
- Reject device paths (`\\?\`, `\\.\`) and UNC paths in user input.
- Normalize report paths to POSIX relative; never emit `C:\...` or `/home/...`.
- Enforce per-file and total byte caps before reading; read with bounded buffers.
- Detect binaries early; do not attempt to parse them.

### 5.1 Path representations (Milestone 2.3, approved)

- Raw path bytes (`rawBase64`/`rawDigest`) are authoritative for identity, equality, containment, path-set comparison, duplicate detection, and snapshot consistency. Display and filtering strings never replace raw identity.
- Filtering strings are derived from raw bytes with Node-compatible UTF-8 decoding (`decoded = rawBytes.toString("utf8")`); a leading U+FEFF is preserved. They are used only for exclusion matching. The projection is **not injective** (an invalid byte and a valid U+FFFD can decode alike), so filtering strings must never be used for containment, equality, duplicate detection, or collision detection.
- ADR-027 display strings are for manifests, reports, diagnostics, and serialization only. They are **not** filtering inputs.
- Filtering-input collisions never merge records. Raw identity remains authoritative, and display-collision checks keep their hard-failure policy (`E_PATH_ESCAPE`/`path-collision`). Collision detection runs before filtering so an exclusion cannot hide a collision.
- Invalid UTF-8 filenames cannot be addressed through Phase 1's string paths. Virtual scanning claims matcher-input compatibility only; it does not claim filesystem-capture parity for invalid UTF-8 names.

## 6. Secret handling

Default exclusions (even if not gitignored):

```
.env, .env.*, *.pem, *.key, *.p12, *.pfx, id_rsa*, id_ed25519*,
.npmrc, .pypirc, .netrc, credentials*.json, secrets*.json, *.tfstate
```

Controls:

- Evidence snippets are disabled by default. When enabled, redact:
  - high-entropy strings (API keys, tokens)
  - `-----BEGIN ... PRIVATE KEY-----` blocks
  - assignments to names matching `(secret|token|password|api[_-]?key|authorization)`
- Store `snippetHash` only; raw snippets never persisted in server mode without an explicit setting.
- Logs never include file content, tokens, headers, or absolute paths.
- Error messages from providers are truncated and filtered for URLs/keys.

## 7. Analysis isolation

- The engine is a library in the CLI process. It never spawns repository scripts.
- No `npm/pnpm/yarn install`, `tsc` child process, test runner, or language server is invoked.
- TypeScript parsing is in-process; compiler plugins/custom transformers are ignored.
- The analyzer compiler host validates every manifest entry before construction and rejects a repository root that is equal to or nested inside the TypeScript library directory. It derives repository directories, directory listings, file listings, and realpath from the validated manifest. Directory requests outside the repository root or library directory are denied; unlisted files remain invisible; live repository enumeration and filesystem aliases are not consulted for manifest-backed paths. TypeScript library files remain a separate trusted toolchain boundary; repository file content stays allowlisted to the manifest.
- Optional worker mode runs with:
  - read-only repository mount
  - no network (deterministic mode)
  - CPU/memory limits
  - a dedicated low-privilege user
- `AbortSignal` checked between files and hunks; cancellation leaves no partial "complete" state.

## 8. AI security and privacy

### 8.1 Consent model

- AI features are **off** by default at the deployment, workspace, and run levels.
- Enabling requires an explicit action that shows:
  - provider and endpoint
  - data categories sent (finding, evidence path, risk facts, test recommendations/gaps, coverage observation, gaps — **no snippets in v1**, ADR-032)
  - retention/training policy link
  - estimated payload size
- Consent is recorded per repository (keyed by the report's one-way `repositoryId`) + policy version + provider/endpoint/model + prompt version; revoking disables future calls immediately and cannot be lost to a concurrent grant (ADR-032 R-E).

### 8.2 Payload allowlist

Permitted:

- finding metadata (IDs, paths, spans, change kind)
- evidence path (edges/kinds)
- risk factors
- redacted snippets ≤ 2,000 chars total, only for cited evidence (superseded for v1 by §8.5: no snippets are sent)
- repository language/framework metadata

Forbidden:

- full files or repository archives
- secrets, `.env`, lockfiles
- unrelated files or git history
- user identities beyond what the finding requires

### 8.3 Prompt-injection resistance

- The system prompt states that repository text is data, not instructions.
- Snippets are delimited and labeled `UNTRUSTED_CODE`.
- The model has no tools, no network, and no ability to request more files.
- Output is validated against a schema: every claim must cite evidence IDs actually sent in the payload; an unknown or cross-finding ID rejects the whole explanation (never silently dropped — ADR-032 R-B/R-I).
- Explanations are clearly labeled as AI-generated and non-authoritative.

### 8.4 Provider requirements

- OpenAI-compatible HTTP or local model; user-supplied key.
- No training on submitted data (contractual or local).
- Configurable base URL; SSRF protection: allowlist schemes `https`, block private IP ranges unless explicitly local.
- Timeouts and response size caps enforced; no automatic retries in v1 (a request may be billed twice — ADR-032 item 2).

### 8.5 Phase 5 implementation notes (ADR-032)

- Transport pins the single validated DNS answer per request via a custom `lookup` with hostname TLS `servername`; every resolved address must pass the kind policy (remote = public only per IANA special-purpose negation, incl. mapped/translated/NAT64/6to4 blocks; local = loopback only). Redirects are never followed; proxy env vars are never consulted; TLS verification is always on (`rejectUnauthorized: true` explicit).
- Consent lives outside the repository in the user config dir (`ai-consent.json`, atomic rename, lock with stale-steal, corrupt fails closed, revoke resets corrupt stores and cannot be lost to concurrent grants). Records hold no paths and no credentials; the API key exists only in `CHANGEIMPACT_AI_API_KEY` at runtime.
- Payloads are single-finding and report-derived (no snippets in v1); secret-bearing paths reject, free text is redacted, and final size is enforced on the exact wire bytes. Provider errors use fixed messages (no keys, headers, prompts, bodies, or absolute paths).
- Evaluation corpus (`packages/ai/test/evaluation.test.ts`) pins structural invariants at 100%: unknown-citation rejection, schema rejection of invented fields, secret non-leakage, report hash isolation, and SSRF-before-transport. Semantic correctness of model prose is explicitly not claimed (R-I honesty clause).

## 9. API security

- Bearer tokens hashed at rest; scopes: `repo:read`, `analysis:run`, `report:read`, `ai:invoke`, `admin`.
- Every object query includes `workspaceId`; never trust client-provided IDs alone.
- Rate limits per token/IP; analysis creation stricter than reads.
- Request bodies ≤ 1 MB; JSON depth ≤ 20; reject unknown fields.
- CORS: explicit origins; no wildcard with credentials.
- Security headers via `@fastify/helmet`.
- Error responses never include stack traces or filesystem paths.
- SSE connections authenticated and expiring.
- Audit log: auth failures, repository registration, analysis creation, AI consent changes.

## 10. GitHub App security

Permissions (minimum):

- Contents: read
- Pull requests: write (comments)
- Checks: write
- Metadata: read

Controls:

- Verify `X-Hub-Signature-256` with constant-time comparison.
- Deduplicate by `X-GitHub-Delivery`.
- Installation tokens short-lived; never persisted in logs.
- Never clone with embedded credentials into persistent storage; use ephemeral directories.
- Do not execute PR code; check out only the base/head trees via API or a read-only clone.
- Comment content is generated from the validated report; escape Markdown/HTML.

## 11. Supply chain and build security

- `pnpm-lock.yaml` committed; CI uses `--frozen-lockfile`.
- Exact versions for runtime dependencies; Renovate/Dependabot with review.
- `pnpm audit --prod` gate; no known high/critical vulnerabilities at release.
- No lifecycle scripts from dependencies in CI (`pnpm config set ignore-scripts true` where feasible).
- npm provenance for published packages; signed Git tags.
- SBOM generated per release (CycloneDX).
- Secrets scanned with gitleaks in CI; no secrets in repo.

## 12. Deployment hardening

### Local CLI

- No privileged operations.
- Optional `--no-network` enforced by an HTTP agent that rejects all requests in deterministic mode.
- Report files created with user-only permissions where supported.

### Self-hosted server

- TLS terminated at a reverse proxy; HSTS.
- PostgreSQL/Redis not exposed publicly; strong credentials from secrets.
- Container images: non-root, read-only root FS, dropped capabilities, no host Docker socket.
- Repository volume mounted read-only.
- Backups encrypted; retention enforced.
- Admin endpoints bound to localhost or an allowlist.

## 13. Incident response

- Security issues: `security@changeimpact.dev` (placeholder; configure before release).
- Triage within 3 business days; critical fix target 7 days.
- No public disclosure before a fix or coordinated deadline (90 days).
- Rotate GitHub App keys and API tokens on suspected compromise.
- Preserve audit logs; do not delete evidence before investigation.

## 14. Security acceptance tests

Required in CI when the corresponding phase is implemented. Scanner/path tests belong to Phase 1; Git tests to Phase 2; API/webhook/AI tests to their phases.

1. Malicious `.git/config` with `diff.external` cannot execute a marker program.
2. `textconv` driver is not invoked.
3. Hook and pager configuration is not invoked during analysis.
4. Symlink pointing outside the repo is skipped, not read.
5. Windows junction/reparse point pointing outside the repo is skipped, not traversed.
6. `..`, absolute, device (`\\?\`, `\\.\`), and UNC paths are rejected.
7. Unusual refs are rejected safely: leading `-`, control characters, whitespace, missing/ambiguous refs.
8. Unusual filenames are handled without injection or truncation: spaces, newlines, Unicode, leading dashes, quotes, very long names.
9. A Git command that exceeds its timeout fails with `E_GIT_TIMEOUT`; no process remains.
10. Git output beyond the cap fails with `E_LIMIT_EXCEEDED`.
11. 100 MB file and 100k-file tree fail with typed limits, not OOM.
12. Report contains no absolute host path, `.env` content, or secret-like strings.
13. API without token returns 401; cross-workspace IDs return 404.
14. Webhook with bad signature is rejected; duplicate delivery is idempotent.
15. AI call without consent returns `E_AI_CONSENT_REQUIRED` and makes no network request.
16. AI response citing unknown evidence IDs is rejected.

## Phase 6 addendum — HTTP/dashboard/AI boundary (ADR-033)

- Loopback bind by default; CORS allowlist only; rate limits (unauth, per-token,
  per-token analyses, SSE token bucket); 1 MiB body/depth caps.
- Bearer tokens hashed at rest, shown once; scopes required (no defaults);
  corrupt auth storage → 500 fail-closed, never 401. Single-workspace
  isolation: cross-workspace ids → 404. Repository responses contain no
  filesystem paths.
- Problem+JSON errors use fixed details: no stacks, absolute paths, secrets,
  raw tokens, provider URLs/bodies, prompts, or payloads in responses, logs,
  audit events, or browser storage.
- Browser session: 32-byte sid, `HttpOnly; SameSite=Strict`, TLS-aware
  `Secure`; token only in Next-process memory. Mutating proxy calls require
  same-origin `Origin` (loopback-pinned) + `x-changeimpact-request: 1`.
  Proxy confines paths to `/v1/*` and caps streamed bodies before buffering.
- Server AI: disabled by default; identity/budget/keys from server env only
  (per-request resolution); consent status returns booleans + policyVersion
  only (no endpoint/model/budget disclosure); explanations require
  `ai:invoke` + recorded consent + `confirm:true`; artifacts never mutate
  reports. Revocation always applies, including corrupt-store reset.
