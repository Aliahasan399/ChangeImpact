# CLI configuration guide

ChangeImpact discovers an optional repository configuration file for
`scan`, `changes`, and `analyze` (ADR-034 R-A). Configuration is
security-sensitive input: it is **never executed**.

## Discovery and precedence

1. Explicit `--config <path>` file, if given.
2. `changeimpact.config.json` in the repository root (wins over `.ts`).
3. `changeimpact.config.ts` in the repository root.
4. No file: built-in defaults.

The repository root is resolved from the target path
(`discoverRepositoryLayout`); for non-Git scan targets the target
directory itself is used (no ancestor search). `explain`, `ai`, and
`server` commands never load config.

Precedence (highest last): **defaults < config file < environment <
CLI flags**. Only two environment variables are honored:
`CHANGEIMPACT_FAIL_ON` (low|medium|high|critical; invalid values fail
fast) and `CHANGEIMPACT_NO_NETWORK=1`. Environment/config can never
enable AI — the Phase 5 consent gates (`--allow-ai` + recorded consent)
remain separate.

## JSON config

Strict schema — unknown fields are rejected (`E_CONFIG_INVALID`):

```json
{
  "failOn": "high",
  "comparison": "merge-base",
  "includeUntracked": false,
  "changedOnly": false,
  "noNetwork": false,
  "include": ["src/**"],
  "exclude": ["fixtures/**"],
  "maxFiles": 20000,
  "maxDepth": 32
}
```

Fields: `failOn`, `comparison`, `includeUntracked`, `include`,
`exclude`, `changedOnly`, `noNetwork`, and scan caps (`maxFiles`,
`maxDirectories`, `maxEntries`, `maxFileBytes`, `maxTotalBytes`,
`maxDepth`, `maxGaps`).

## TypeScript config (static only)

`changeimpact.config.ts` is parsed with the TypeScript compiler parser
and evaluated under a restricted literal grammar — the file is never
executed, transpiled-and-run, or imported. Supported: a single exported
object literal (directly, via one `const` indirection, `as const`, or
`satisfies`), plain keys, string/decimal-number/boolean/null literals,
arrays, nested objects, and negative numbers. Everything else —
imports, calls, spreads, computed keys, duplicate keys, template
strings, identifier values, binary expressions — is rejected with
`E_CONFIG_UNSUPPORTED`, as are files over 64 KiB or 10,000 AST nodes.
When in doubt, use JSON.

## Init

```bash
changeimpact init                 # writes changeimpact.config.json
changeimpact init --ts            # writes changeimpact.config.ts
changeimpact init --force         # overwrite an existing config
changeimpact init --github-actions  # also writes .github/workflows/changeimpact.yml
```

`init` refuses to overwrite an existing config (or workflow) without
`--force`, never uses the network, and never writes secrets.

## Include / exclude

`--include` and `--exclude` accept repeatable, comma-separated,
repository-relative POSIX picomatch patterns (`*`, `**`, `?`, character
classes; negation `!` patterns and `..` segments are rejected, as are
absolute paths). Comma-containing brace globs must be passed as
separate repeated flags. They apply after built-in ignores and
`.gitignore`/`.changeimpactignore`. Dropped entries are counted into
a `scope-excluded` gap (filesystem scans count an excluded directory
once; virtual scans count per file; base+head snapshot drops both
count); affected analyses are marked **partial** — an incomplete
graph is never presented as complete.

## Changed-only

`--changed-only` is a *presentation projection* for `analyze` text and
Markdown output: listed findings are limited to changed files while
the full dependency-graph analysis (and JSON output) always retains
every finding, including transitive ones.

## Fail-on gate

`--fail-on <band>` exits 1 when any assessed finding is at or above
the band **or** the analysis is incomplete (partial scan or any
unassessed finding) — absent risk is never treated as low risk.

## No-network

`--no-network` (or config/env equivalent) installs an in-process guard
blocking the global `fetch` and `http`/`https` property lookups made
after installation (typed `E_NO_NETWORK`); `explain --allow-ai` is
additionally refused before any provider work. Library `execute*`
calls do not install the guard (binary `main()` only), references to
`fetch` captured before installation still work, and direct
`net`/`tls`/`dns` socket use bypassing fetch/http(s) is outside the
guard's claim. Local Git operations are unaffected.

## GitHub Actions example

`changeimpact init --github-actions` writes a workflow that checks out
the target PR with full history, checks out ChangeImpact at a pinned
full-SHA ref, builds it, and runs the CLI gate offline
(`--fail-on high --no-network`) with `contents: read` only. Bump the
`ref:` pin deliberately per ChangeImpact release; never track a moving
branch. The workflow intentionally does not use `pull_request_target`
and never runs target-repository code.
