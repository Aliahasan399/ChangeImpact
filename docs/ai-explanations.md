# AI Explanations — ChangeImpact Phase 5

Optional, consent-gated, evidence-only explanations for deterministic
findings (ADR-007, ADR-032). The deterministic engine owns every finding,
evidence ID, and risk score; AI can only explain a selected finding from
an allowlisted payload and can never change the analysis.

**AI prose is non-authoritative.** Every AI artifact is labeled
"AI-generated explanation — non-authoritative." Citation validation proves
a cited evidence ID exists in the payload; it does not prove the model's
sentence is true. Review explanations like any untrusted text.

## Quick start

```bash
# 1. Enable the feature + workspace gates (both default OFF)
export CHANGEIMPACT_AI_ENABLED=1
export CHANGEIMPACT_AI_WORKSPACE_POLICY=allow

# 2. Configure a provider (local example; remote needs an API key)
export CHANGEIMPACT_AI_PROVIDER_KIND=local
export CHANGEIMPACT_AI_BASE_URL=http://127.0.0.1:11434/v1
export CHANGEIMPACT_AI_MODEL=your-model

# 3. Review the preview and record consent (--yes, or interactive TTY)
changeimpact ai consent --repo . --yes

# 4. Explain one finding (deterministic fallback needs none of this)
changeimpact explain --run report.json --finding <finding-id>
changeimpact explain --run report.json --finding <finding-id> --dry-run
changeimpact explain --run report.json --finding <finding-id> --allow-ai --out explanation.json

# Revoke any time (offline, works even if the checkout is gone)
changeimpact ai revoke --repo .
changeimpact ai revoke --repository-id <64-hex>
```

## Commands

| Command | Behavior |
| --- | --- |
| `explain` (plain or `--fallback`) | Deterministic offline explanation from report facts. No network, no consent, no provider config needed. |
| `explain --dry-run` | Builds the exact payload that would be sent; prints provider identity, byte size, SHA-256, omissions/redaction counts, and the payload. Never contacts a provider, never writes consent state. |
| `explain --allow-ai` | Full gate chain (below), then one provider request. Failures are typed errors — never a silent fallback. |
| `ai consent --repo <path> [--provider-kind remote\|local] [--base-url <url>] [--model <id>] [--max-payload-bytes N] [--yes]` | Shows the full consent preview and records consent only on explicit acceptance (TTY `y` or `--yes`). |
| `ai revoke --repo <path>` / `--repository-id <hex64>` | Revokes immediately, offline, never gated by feature settings. |

`explain` options: `--run`, `--finding` (required), `--format text|json`,
`--out`, `--repo` (`--allow-ai` only), `--provider-kind`, `--base-url`,
`--model`, `--timeout-ms`, `--max-response-bytes`, `--max-payload-bytes`.
Flags override environment per field.

## The four gates (all must pass before any network request)

1. **Feature enable** — `CHANGEIMPACT_AI_ENABLED=1` (default off).
2. **Workspace policy** — `CHANGEIMPACT_AI_WORKSPACE_POLICY=allow`
   (default deny; a repo-local file is never trusted as policy).
3. **Recorded consent** — exact match on policy version
   (`ai-policy/1.0`), provider kind/id, endpoint identity, model, prompt
   version (`explain-finding@1.0.0`), snippet setting (always off in v1),
   payload budget, and data categories; not revoked. Stored outside the
   repository in the user config dir (`ai-consent.json`, atomic writes,
   restrictive permissions, lock-protected; corrupt stores fail closed).
4. **Invocation permission** — the `--allow-ai` flag on this command.
   Stored consent or an API key alone never triggers a request.

Consent is keyed by the report's one-way `repositoryId` (never sent to a
provider). Changing provider, endpoint, model, budget, or policy version
invalidates prior consent. Revocation cannot be lost to a concurrent
grant (lock + freshest-state writes + resurrection guard).

## Configuration

| Env var | Meaning | Default |
| --- | --- | --- |
| `CHANGEIMPACT_AI_ENABLED` | `1` enables the feature gate | off |
| `CHANGEIMPACT_AI_WORKSPACE_POLICY` | `allow` passes the workspace gate | deny |
| `CHANGEIMPACT_AI_PROVIDER_KIND` | `remote` or `local` (required for AI calls) | — |
| `CHANGEIMPACT_AI_BASE_URL` | OpenAI-compatible base URL (required) | — |
| `CHANGEIMPACT_AI_MODEL` | Model identifier (required) | — |
| `CHANGEIMPACT_AI_API_KEY` | Runtime-only credential; remote requires it, local sends it only if set. Never persisted anywhere. | — |
| `CHANGEIMPACT_AI_TIMEOUT_MS` | Overall request timeout (1000–120000) | 30000 |
| `CHANGEIMPACT_AI_MAX_RESPONSE_BYTES` | Response cap (1024–4 MiB) | 1 MiB |
| `CHANGEIMPACT_AI_MAX_PAYLOAD_BYTES` | Payload budget (1024–65536); must equal the consented budget | 16384 |
| `CHANGEIMPACT_CONFIG_DIR` | Consent store directory override (absolute path) | platform config dir |

Consent/recorded settings are also shown by `ai consent` before
acceptance. There are no defaults for kind/base-url/model: an AI request
or consent grant without them fails `E_AI_PROVIDER_CONFIG`.

## Providers and network security

One OpenAI-compatible chat-completions adapter serves both kinds
(non-streaming, temperature 0, no tools, no retries).

- **Remote**: HTTPS only; every DNS answer must be a public IP (IANA
  special-purpose ranges are rejected, incl. private/loopback/link-local/
  CGNAT/multicast/documentation, IPv4-mapped/compatible/translated forms,
  6to4 and NAT64 embedding). The validated address is pinned for the
  connection (TLS servername stays the configured hostname). Redirects
  are never followed; proxy env vars are ignored; TLS is always verified.
- **Local**: loopback only (`127.0.0.1`, `::1`, or a hostname resolving
  exclusively to loopback), explicitly configured. HTTP is allowed on
  loopback; HTTPS also supported. A remote endpoint is never silently
  treated as local or vice versa.

Response handling is strict: HTTP status mapping (401/403 auth → config,
404 → unsupported, 429/5xx → network, 3xx → endpoint rejected), envelope
validation (tool calls, refusals, truncated/empty completions rejected),
streamed byte caps, timeouts and caller cancellation.

## Payload (what leaves your machine)

Per explanation, exactly one finding's allowlisted data
(`ai-payload@1.0`): report context (`reportSchemaVersion`, `analysisId`,
`comparison` — never `repositoryId`), the finding's identity fields, its
evidence rows (finding refs plus risk-factor rows present in the report),
risk facts when present, its recommendations/test-gaps, its coverage
observation, and target-linked gaps. Deterministic truncation (recorded
in `omitted`) shrinks optional sections to fit the consented byte budget;
essential identity/evidence is never dropped (else
`E_AI_PAYLOAD_LIMIT`).

Never sent: full files or snippets (none in v1), `.env`/secret-bearing
paths (rejected), credentials, lockfiles, unrelated findings/files,
git history or author identities, absolute paths, environment variables,
the whole report.

Free-text fields (gap detail, evidence specifier) pass layered secret
redaction (PEM blocks, authorization values, secret assignments, bearer
tokens, high-entropy strings). Redaction is best-effort, not a proof —
residual risk remains for novel secret formats.

## Response contract and citations

The model returns only `{summary, mechanism, riskRationale, caveats,
claims[{text, evidenceIds}]}`. The application attaches trusted identity
(finding, provider, model, prompt version) itself. Every claim must cite
evidence IDs actually sent in the payload; unknown, cross-finding, or
duplicate citations reject the whole explanation
(`E_AI_CITATION_INVALID`). Invented fields (scores, new findings/edges,
identity overrides) fail strict schema validation. Artifacts
(`ai-explanation@1.0`) are stored separately from deterministic reports
and never affect report hashes, IDs, or scores.

The deterministic fallback (`--fallback`, or plain `explain`) produces
the same artifact shape with `status: deterministic-fallback` from report
facts alone — evidence path, test mapping, coverage, risk factors, gaps,
and caveats — with no network or configuration.

## Errors and exit codes

Exit `0` success (incl. fallback/dry-run/declined consent),
`1` only the existing `analyze --fail-on` policy,
`2` usage + `E_AI_DISABLED`/`E_AI_CONSENT_REQUIRED`/
`E_AI_PROVIDER_CONFIG`/`E_AI_POLICY_UNVERIFIED`,
`3` all other failures (`E_SCHEMA`, provider/network/timeout/response/
citation/payload codes, `E_LIMIT_EXCEEDED`).

## Library callers

`@changeimpact/ai` exports the building blocks (`buildFindingPayload`,
`createOpenAiCompatibleProvider`, `explainFindingWithProvider`,
`buildFallbackExplanation`). Consent gating is the caller's
responsibility at library level: `explainFindingWithProvider` does not
check consent — the CLI composition (above) is the supported,
gate-enforced path.

## Compatibility and limitations

- Reports: `impact-report@1.1` fully; `@1.0` works with risk/test/
  coverage sections explicitly unavailable (fallback states this).
- No live provider is contacted in development, tests, or CI; transport
  is exercised against loopback mock servers only.
- Snippets are deferred: a report carries no source text, so v1 sends
  none. Enabling them needs a future consent policy version.
- DNS pinning validates every resolved address per request; exotic
  on-path translators (SIIT/NAT64) are blocked by prefix policy, and
  same-principal env control remains the user's own responsibility (R-F).
- Model prose can simply be wrong. Structural guarantees (identity,
  citations exist, schema, sizes, no fact mutation) are enforced;
  semantic truth is not claimed.
