# Packaging and distribution (Phase 8)

ChangeImpact ships the local-first CLI as the npm package **`@changeimpact/cli`**
(version `1.0.0`). npm remains the primary distribution channel; the
single-binary alternative was evaluated and rejected for v1 (see below).
Server mode is distributed as container images via the repository's
`Dockerfile`/`docker-compose.yml` (see [SELF_HOSTING.md](SELF_HOSTING.md)).

## Publishable closure (ADR-035 R-H / A13)

Only the CLI and the workspace libraries it requires are publishable. Every
package in the workspace is versioned together at `1.0.0`; the server-only
packages stay `private: true`.

| npm package | Workspace path | Notes |
| --- | --- | --- |
| `@changeimpact/cli` | `apps/cli` | `bin: changeimpact -> ./dist/index.js`, README, LICENSE |
| `@changeimpact/core` | `packages/core` | includes `./api` subpath export |
| `@changeimpact/repo-intel` | `packages/repo-intel` | |
| `@changeimpact/analyzer-ts` | `packages/analyzer-ts` | runtime dependency on pinned `typescript` |
| `@changeimpact/git-intel` | `packages/git-intel` | |
| `@changeimpact/report` | `packages/report` | |
| `@changeimpact/engine` | `packages/engine` | |
| `@changeimpact/ai` | `packages/ai` | |
| `@changeimpact/server-store` | `packages/server-store` | |
| `@changeimpact/postgres-store` | `packages/postgres-store` | includes generated Prisma client under `dist/generated`; used by explicit CLI PostgreSQL paths only |

Not published: `@changeimpact/api`, `@changeimpact/worker`,
`@changeimpact/web`, `@changeimpact/github`, `@changeimpact/observability`
(private server/application packages). No publishable package depends on a
private package.

The machine-readable source of truth is
[`scripts/release/cli-closure.mjs`](../scripts/release/cli-closure.mjs),
enforced by `test/release-packaging.test.ts`.

## Building and verifying packages

Run after `pnpm build` (the scripts refuse to pack missing build output):

```sh
pnpm build
node scripts/release/pack-cli.mjs release-artifacts/cli
node scripts/release/verify-cli-packages.mjs release-artifacts/cli
node scripts/release/smoke-install-cli.mjs release-artifacts/cli
```

- **`pack-cli.mjs`** runs `pnpm pack` for each closure package and writes
  `cli-packages-manifest.json` with versions, sizes, and SHA-256 digests.
  pnpm rewrites `workspace:*` dependencies to the exact release version
  (`1.0.0`) and packs the root MIT `LICENSE` into every tarball.
- **`verify-cli-packages.mjs`** checks the tarball set, manifests (version,
  MIT license, public access, `engines.node >= 24`, no `private`, no
  remaining `workspace:` ranges, no private/out-of-closure dependencies),
  required entry points and generated Prisma files, the CLI README/bin
  shebang, LICENSE text, manifest hashes, and rejects sources, tests, source
  maps, `.tsbuildinfo`, env files, secrets directories, and `node_modules`.
  Package `files` entries exclude `dist/**/*.map` and `dist/.tsbuildinfo`.
- **`smoke-install-cli.mjs`** performs a clean-room `npm install` of the ten
  tarballs into an empty temporary project, then runs the installed
  `changeimpact` bin: `--version` (`1.0.0`), `--help`, two `scan` runs on a
  standalone TypeScript fixture (byte-identical deterministic output),
  a real git-backed `analyze --worktree` run on Windows/Linux (skipped on
  macOS, where the Git ABI gate intentionally does not support analysis yet),
  and a dynamic `import("@changeimpact/postgres-store")` check. It verifies
  that no private server package was installed.

The CI `clean-install` job runs these three commands on `ubuntu-latest`,
`windows-latest`, and `macos-15-intel` (Intel macOS; GitHub's hosted arm64
macOS capacity was unavailable on 2026-12-16) with Node 24 after a frozen
install and workspace build. Local runs of the same commands are verification
evidence, not a substitute for CI.

## Versioning and release flow

- Bump together: root `package.json`, all 15 workspace `package.json` files,
  `CLI_VERSION` in `apps/cli/src/index.ts`, `RELEASE_VERSION` in
  `scripts/release/cli-closure.mjs`, and the emitted `TOOL_VERSION` /
  `ANALYZER_TS_VERSION` / `REPO_INTEL_VERSION` / `GIT_INTEL_VERSION`
  constants (enforced by `test/release-packaging.test.ts`).
- The tag-triggered workflow [`.github/workflows/release.yml`](../.github/workflows/release.yml)
  runs on `v*.*.*` tags:
  1. `build-release` (Ubuntu, Node 24, Node/pnpm setup, `contents: read`):
     frozen install, production advisory audit, full build, generated Prisma
     client freshness check, lint/typecheck, tag↔version check, pack + verify
     of the ten tarballs, license audit report, CycloneDX 1.6 SBOM, clean-room
     install smoke, SHA256SUMS generation + verification, and artifact upload.
  2. `publish` (the only job with `id-token: write`, plus
     `attestations: write`; `contents: read`): verifies downloaded checksums,
     generates GitHub artifact provenance attestations with
     `actions/attest-build-provenance` (pinned by SHA) for the tarballs, SBOM,
     manifest, license report, and checksums, then publishes the verified
     tarballs in dependency order with `pnpm publish --provenance` via npm
     **trusted publishing (OIDC)**. No long-lived npm token is stored in the
     repository.
  3. `github-release` (`contents: write` only): downloads the artifacts,
     re-checks `SHA256SUMS`, and creates (or idempotently updates on a rerun)
     the GitHub Release with the tarballs, SBOM, license report, manifest, and
     checksums. `--generate-notes` fills release notes.
- **Manual dry run:** the workflow also accepts `workflow_dispatch` with a
  `tag` input (default `v1.0.0`). Only `build-release` runs on a manual
  dispatch; `publish` and `github-release` are restricted to tag pushes, so a
  dispatch never publishes npm packages or creates a GitHub Release.
- **Operator prerequisites for npm publication (external):**
  1. Own/control the `@changeimpact` npm scope and the ten package names, and
     **ensure the ten packages already exist on the npm registry** before
     trusted publishers can be configured (`npm trust` requires an existing
     package, write access, account-level 2FA, and npm >= 11.15.0). A
     public-registry 404 is not proof a name is unclaimed. The 2026-12-17
     preflight found all ten names returning HTTP 404 and no authenticated
     local npm session, so the operator must first bootstrap the package
     entries with their own authenticated npm CLI and 2FA (for example
     placeholder/bootstrap versions, or an explicitly approved manual first
     publish; never commit a token or use a long-lived CI token). Then
     configure a trusted publisher for each package pointing at GitHub repo
     `Aliahasan399/ChangeImpact`, workflow filename `release.yml` (no
     environment required). This cannot be done from this repository.
     Per current npm trusted-publishing rules: a newly created trusted
     publisher configuration must complete its first successful publish
     within **2 days**; and configurations created after **2026-09-03**
     default to staged publishing only, so enable **"Allow npm publish"**
     (direct publish) in addition to staged publishing for `pnpm publish` to
     succeed. ([npm trusted publishing docs](https://docs.npmjs.com/trusted-publishers),
     [npm trust docs](https://docs.npmjs.com/cli/v11/commands/npm-trust))
  2. Set the GitHub repository Actions variable
     `NPM_TRUSTED_PUBLISHING_ENABLED=true` (Settings → Secrets and variables →
     Actions → Variables) when publication should occur. Until it is set, the
     publish step is skipped with a job-summary note while attestations and
     the GitHub Release still run.
  3. Re-run the tag workflow after enabling the variable for an existing tag
     if that tag's release was created while publication was disabled.
  No npm account, token, or scope registration is performed by this
  repository or its local verification. Until the prerequisite exists,
  publication is reported as outstanding rather than claimed.

### Partial npm publication recovery

`publish-cli.mjs` verifies every tarball hash and manifest entry before
publishing the first package, then publishes in dependency order. A network or
registry failure at package _k_ leaves packages 1.._k_-1 published; npm
versions are immutable, so a rerun fails on the first already-published
package. To recover, either publish the remaining manifest tarballs manually
in dependency order with the same `pnpm publish <tarball> --access public
--no-git-checks --provenance --tag latest` invocation, or fix the cause and
release a new version. Already published packages cannot be overwritten.

## Supply chain gates (P8-8)

- **SHA-pinned actions:** every third-party `uses:` entry in
  `.github/workflows/*.yml` is pinned to a full 40-hex commit SHA (with a
  human-readable version comment); enforced by
  `test/release-packaging.test.ts`.
- **License audit:** `scripts/release/audit-licenses.mjs` walks production
  (`dependencies` + installed `optionalDependencies`) of every workspace
  package through installed `node_modules` via
  `scripts/release/dependency-graph.mjs`, fails on missing required packages,
  missing/unparseable licenses, or disallowed SPDX expressions, and writes
  `license-report.json` with no host paths or timestamps. Allowlist: `0BSD`,
  `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `CC-BY-4.0`, `ISC`, `MIT`.
  Documented exception: optional Next.js `@img/sharp-*` platform binaries
  carrying libvips under `LGPL-3.0-or-later` (`Apache-2.0 AND
  LGPL-3.0-or-later` on some platforms); they are not in the CLI npm closure
  and are unmodified separate dependencies. Ordering is code-point
  deterministic; the report records `platform: { os, arch }` and skipped
  uninstalled optional packages, so reports from different platforms are
  explicitly platform-specific.
- **Advisory audit / override:** CI and release run
  `pnpm audit --prod --audit-level high`. `@prisma/config@7.10.1` pins
  `effect@3.20.0`, which is affected by GHSA-7589-6fvf-x4pw;
  `pnpm-workspace.yaml` overrides `effect` to the patched `3.22.1`. Prisma
  generate/migrate deploy were re-verified with the override.
- **SBOM:** `scripts/release/generate-sbom.mjs` builds a CycloneDX 1.6 JSON
  document directly from the installed pnpm-lock-pinned CLI closure graph
  (`scripts/release/dependency-graph.mjs`) — no network access, no live npm
  resolution, no third-party SBOM generator dependency. Workspace components
  are the ten tarballs with SHA-256 hashes from the closure manifest, tarball
  properties, and closure metadata; external components use the exact
  installed versions and licenses traversed from `node_modules` (matching the
  audited tree), with optional platform packages as installed on the build
  platform recorded in `cdx:changeimpact:build-platform`; dependency edges
  mirror installed resolution. Ordering and `serialNumber` are content-derived
  so the same installed tree yields byte-identical output (verified locally).
  SPDX is not emitted; CycloneDX 1.6 is the SBOM format selected by ADR-035
  R-H.
- **Checksums:** `scripts/release/generate-checksums.mjs` writes and verifies
  `SHA256SUMS` (`sha256sum`-compatible) for all release files; `--verify`
  rejects malformed/unsafe paths, duplicate entries, mismatches, and
  unlisted files. The publish job re-verifies after artifact download and
  `publish-cli.mjs` re-hashes every tarball against
  `cli-packages-manifest.json` before the first publish. `SHA256SUMS` is
  generated after the SBOM and license report (13 files locally: 10 tarballs,
  manifest, license report, SBOM).
- **Tag validation:** `scripts/release/check-release-tag.mjs` requires
  `v1.0.0` (or the current `RELEASE_VERSION`) exactly; mismatch fails before
  packaging.
- **CI job:** `supply-chain` runs the advisory audit, build, tag check, pack,
  verification, license audit, SBOM, and checksums on every push/PR.

## Single-binary evaluation (decision: npm remains primary)

ADR-035 R-H required evaluating a single-binary CLI with measured evidence.
Prototype evaluated on 2026-12-16 on Windows x64 (local Node `v26.5.0`;
bundled with `esbuild@0.28.2`, a build-time-only tool not added to the
project's dependencies; Node SEA built with `node --build-sea`). Prototype
artifacts were temporary and are not shipped.

**Prototype:** an entry calling `main(process.argv)` from the built CLI was
bundled into one CommonJS file and embedded as a Node Single Executable
Application (SEA).

| Measurement | Result |
| --- | --- |
| `@changeimpact/cli` npm tarball (before its external dependencies) | 28,517 bytes (closure total 362,883 bytes across 10 tarballs; local run after P8-7 review fixes) |
| esbuild single-file JS bundle | 19,283,613 bytes |
| Node SEA executable | 123,479,880 bytes |
| `--version` | `1.0.0` (works) |
| Cold `--version` startup (15 runs, spawn-to-exit, noisy local Windows) | Node CLI median 833.4 ms (p95 2057.1 ms); SEA median 611.2 ms (p95 1002.2 ms) |
| `scan` parity on a fixture with `Map`, interfaces, async functions and type references | **Failed**: normal CLI produced 9 edges; SEA produced 7 edges, missing `symbol-reference` and `type-reference` edges |
| `analyze --worktree` on a simple fixture | Works, but only because that fixture did not exercise the missing type edges |
| `server token list --database-url ...` (dynamic PostgreSQL store import) | **Failed**: SEA threw `The "path" argument must be of type string or an instance of URL. Received undefined` from the bundled Prisma client's `import.meta.url` handling; the normal CLI reached the expected `P1001` connection error |

**Root causes:** the TypeScript compiler API loads library `.d.ts` files from
disk relative to its module directory at analysis time, and the generated
Prisma 7 client uses `import.meta.url` plus a dynamic runtime WebAssembly
module import. A single-file bundle/SEA hides those assets, producing wrong
or incomplete analysis edges (not just a startup failure), which violates the
determinism/evidence contract. Node 24 SEA has no virtual filesystem for
assets (Node 26.9+ adds an experimental VFS), and cross-platform signing and
asset-path shims would add complexity disproportionate to v1.

**Decision:** keep npm (`@changeimpact/cli`) as the primary and only v1
distribution. Re-evaluate single-binary packaging only after Node 24 LTS or a
supported bundler can embed compiler library files and Prisma runtime assets
with verified byte-for-byte report parity across Windows, macOS, and Linux.
