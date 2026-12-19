# Clean installation (Windows, macOS, Linux)

This guide installs ChangeImpact from published packages or verifies the
release tarballs in a clean-room directory with no workspace links. The same
steps are automated by the CI `clean-install` job on `ubuntu-latest`,
`windows-latest`, and `macos-15-intel` (Intel macOS; hosted arm64 macOS jobs
could not acquire a runner on 2026-12-16).

## Requirements

| Component | Requirement |
| --- | --- |
| Node.js | 24 or newer (`engines.node >= 24`; CI clean-install uses Node 24) |
| npm | 11+ (bundled with Node 24) |
| Git | Linux 2.50+ or Windows 2.55+ for `changes`/`analyze` (ADR-030 ABI gate); not required for `scan` |
| macOS | Node 24 + npm; `scan` works. Git-backed `changes`/`analyze` currently exit with a typed unsupported-platform error (Git ABI gate supports Windows/Linux only) |

No PostgreSQL, Redis, Docker, account, or network access is needed for the
local CLI; optional AI explanations are off unless explicitly enabled and
consented. Use `--no-network` to block process network access.

## Install from npm (after publication)

```sh
npm install --global @changeimpact/cli@1.0.0
changeimpact --version          # 1.0.0
changeimpact --help
```

Or run without a global install: `npx --yes @changeimpact/cli@1.0.0 --version`.

**Publication status:** `@changeimpact/core@1.0.0` is published on npm with a
matching original `v1.0.0` release tarball hash and verified npm cryptographic
provenance. The remaining nine packages are **not yet published** at `1.0.0`
(they still expose `0.0.0-stage` placeholders). All ten npm Trusted Publishers
are configured for GitHub repository `Aliahasan399/ChangeImpact` and workflow
`release.yml` with direct publishing permission enabled, and the GitHub
repository variable `NPM_TRUSTED_PUBLISHING_ENABLED=true` has been created. The
ten `0.0.1-bootstrap` staged submissions remain pending and untouched (staged
submissions, not published package versions), and the original `v1.0.0`
GitHub Release and its 14 assets remain unchanged. Finish publication with the
manually gated no-rebuild mode in [PACKAGING.md](PACKAGING.md), which waits for
npm's publish-time malware-scanning visibility delay, cryptographically
verifies and skips the published core, and publishes the remaining nine
packages in dependency order. Until all ten `1.0.0` packages are publicly
visible, use the clean-room tarball verification below.

## Verify a sample repository

```sh
mkdir changeimpact-sample && cd changeimpact-sample
mkdir src
# create tsconfig.json with {"include":["src"]} and two TypeScript files,
# then from the repository root:
changeimpact scan . --format json --out scan.json --no-network
```

Expected: exit 0 and a deterministic `graph-summary@1.0` JSON file. On
Windows/Linux, create a git repository with one commit and a modified file to
exercise `changeimpact analyze . --base HEAD --worktree --format json --out
impact.json --no-network` (exit 0, `impact-report@1.1`). `changes` and
`analyze` require Git meeting the version floor above.

Exit codes: `0` success, `1` risk policy gate failed (`--fail-on`), `2`
usage/repository error, `3` analysis/hard-limit failure.

## Clean-room verification from source (tarball/release check)

Requires Node 24, pnpm 11.9, Git, and network access for npm's third-party
dependencies (commander, typescript, zod, Prisma packages, pg, BullMQ,
ioredis and their transitive dependencies). Run from the repository root on
each OS:

```sh
pnpm install --frozen-lockfile
pnpm build
node scripts/release/pack-cli.mjs release-artifacts/release
node scripts/release/verify-cli-packages.mjs release-artifacts/release
node scripts/release/smoke-install-cli.mjs release-artifacts/release
```

`smoke-install-cli.mjs` creates an empty temporary project outside the
workspace, installs the ten tarballs with npm (no pnpm links, no workspace
`node_modules`), and runs the installed `changeimpact` bin: `--version`
(1.0.0), `--help`, two `--no-network` scans with byte-identical output,
git-backed `analyze --worktree` on Windows/Linux (skipped on macOS where the
Git ABI gate does not support analysis), and a dynamic
`import("@changeimpact/postgres-store")` check. It asserts no private server
package was installed and cleans the temporary directory unless `--keep` is
passed.

## Platform notes and troubleshooting

- **Windows:** install Git for Windows 2.55+ if using `changes`/`analyze`; if
  `changeimpact` is not found after a global npm install, check that npm's
  global bin directory (`npm prefix -g`) is on `PATH`. PowerShell execution
  policy affects `.ps1` shims only; `changeimpact.cmd` works in `cmd.exe` and
  PowerShell via the npm shim.
- **macOS:** `scan` and package/CLI administration work; Git analysis is
  intentionally unsupported by the current Git ABI gate (typed error).
- **Linux:** ensure Git >= 2.50 and standard build/runtime libraries required
  by Node 24; headless CI uses `ubuntu-latest`.
- **Offline/network:** `--no-network` guards the CLI process; `scan` never
  invokes Git or network regardless. Optional `explain --allow-ai` requires
  explicit recorded consent and provider configuration.
- **npm install permission errors (Unix):** use a user-owned npm prefix (e.g.
  `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to `PATH`)
  rather than `sudo npm install -g`.

## Verification evidence

- CI `clean-install` matrix: Ubuntu, Windows, and Intel macOS
  (`macos-15-intel`) legs all pass — P8-7 exact-head `f7d3f58` CI 18/18;
  P8-8 merge `00b658e` post-merge CI 10/10 (post-merge main runs have 10
  checks, not duplicated PR/push runs); P8-9 merge `a883db8` post-merge CI
  10/10. Hosted arm64 `macos-latest` jobs were cancelled twice on 2026-12-16
  without acquiring a runner (GitHub capacity notice); the matrix now uses
  `macos-15-intel` for the macOS leg.
- Local Windows clean-room smoke (Node 26.5 local; CI Node 24 authoritative):
  install ok, `--version` 1.0.0, deterministic scan (2 files, 3,417 bytes),
  `analyze --worktree` 1 finding, dynamic PostgreSQL store import ok, no
  private packages.
- The `verify-cli-packages.mjs` script verifies manifest versions, MIT
  license/README/bin shebang, exact workspace dependency rewriting, generated
  Prisma client files, and absence of sources/tests/maps/tsbuildinfo/env
  files in every tarball.
