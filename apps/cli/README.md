# @changeimpact/cli

Deterministic, evidence-based change impact analysis for JavaScript and TypeScript repositories.

ChangeImpact answers three questions about a change, using static analysis only (it never executes repository code, installs packages, or runs tests):

1. What can this change affect?
2. What tests should be re-run?
3. How risky is the change?

## Requirements

- Node.js 24 or newer
- Git 2.50+ on Linux or Git 2.55+ on Windows for `changes` and `analyze`; `scan` does not invoke Git. Git-backed analysis is currently unsupported on macOS (implementation exits with a typed unsupported-platform error); `scan`, `init`, `explain`, and server administration work on macOS.

## Install

```sh
npm install --global @changeimpact/cli
# or per project
npm install --save-dev @changeimpact/cli
```

## Quick start

```sh
# Write a starter config (optional)
changeimpact init . --github-actions

# Deterministic repository summary
changeimpact scan . --format json --out graph.json

# Compare two revisions (or the working tree)
changeimpact changes . --base origin/main --head HEAD --format json

# Blast-radius, test, and risk analysis
changeimpact analyze . --base origin/main --worktree --format md --fail-on high

# Fully offline (blocks network access for the process)
changeimpact analyze . --base origin/main --no-network
```

Exit codes: `0` success, `1` risk policy gate failed (`--fail-on`), `2` usage/repository error, `3` analysis or hard-limit failure.

The CLI is local-first: no account, telemetry, server, database, Redis, or GitHub App is required. Optional AI explanations are off by default and require explicit recorded consent (`changeimpact ai consent` / `changeimpact explain`).

## Server administration

The same binary can mint API tokens and import file-backed server state into PostgreSQL when server mode is used (`changeimpact server token ...`, `changeimpact server migrate-storage ...`). Server mode itself is self-hosted with Docker Compose; see the repository's `docs/SELF_HOSTING.md`.

## Documentation

- Repository: <https://github.com/Aliahasan399/ChangeImpact>
- CLI configuration: <https://github.com/Aliahasan399/ChangeImpact/blob/main/docs/cli-configuration.md>
- Self-hosting: <https://github.com/Aliahasan399/ChangeImpact/blob/main/docs/SELF_HOSTING.md>

## License

MIT
