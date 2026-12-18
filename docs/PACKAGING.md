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
  2. `publish` (`id-token: write`, plus `attestations: write`;
     `contents: read` — the only tag-push job with `id-token: write`):
     verifies downloaded checksums,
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
- **Manual dispatch (`workflow_dispatch`):** the workflow accepts three
  inputs: `tag` (string, default `v1.0.0`), `publish_existing_release`
  (required boolean, default `false`), and `confirm_release` (string, default
  empty; must be exactly `v1.0.0` to authorize publishing existing assets).
  - **Manual dry-run/build-only mode — only when `publish_existing_release=false`:**
    with the default `publish_existing_release=false`, only `build-release`
    runs; `publish`, `github-release`, and `publish-existing-release` are
    skipped, so this mode never publishes npm packages or creates/updates a
    GitHub Release. This build-only dry run does not apply when
    `publish_existing_release=true`.
  - With `publish_existing_release=true`, only the isolated
    `publish-existing-release` job runs, and only on `refs/heads/main` with
    `tag=v1.0.0`, `confirm_release=v1.0.0`, and repository variable
    `NPM_TRUSTED_PUBLISHING_ENABLED=true`. `build-release`, the tag-push
    `publish` job, and `github-release` are all skipped. If any gate fails,
    the dispatch fails closed: no build, publish, or release job runs. See
    [Publishing existing v1.0.0 release assets](#publishing-existing-v100-release-assets-manual-no-rebuild).
- The tag-push path for future releases is unchanged.
- **Operator prerequisites for npm publication (external):**
  **Current verified status (2026-12-18):**
  - All ten public package names already exist on the npm registry with public
    placeholder version `0.0.0-stage` (`dist-tags.latest=0.0.0-stage`).
  - Ten `0.0.1-bootstrap` staged submissions remain pending and untouched.
    These are **staged submissions, not published package versions** — they are
    not approved, published, or installable.
  - No `1.0.0` version has been published yet.
  - npm Trusted Publisher configuration for the ten packages remains
    outstanding and must be configured by the operator.
  - Repository variable `NPM_TRUSTED_PUBLISHING_ENABLED` remains unset.

  The operator must:
  1. Own/control the `@changeimpact` scope and configure a trusted publisher
     for each of the ten existing package names pointing at GitHub repo
     `Aliahasan399/ChangeImpact`, workflow filename `release.yml`, and **no
     environment** (the `publish-existing-release` job declares no
     `environment:`). Per current npm trusted-publishing rules: a newly
     created trusted publisher configuration must complete its first
     successful publish within a **2-day window**; configurations created
     after **2026-09-03** default to staged publishing only, so enable
     **"Allow npm publish"** (direct publish) in addition to staged
     publishing — direct publish is required for both `pnpm publish` (tag
     path) and `npm publish` (existing-release path) to succeed; trusted
     publishing requires npm >= 11.5.1 (the existing-release job pins npm
     `11.21.3`) on a GitHub-hosted runner; and no long-lived npm token or
     `NODE_AUTH_TOKEN` is used (OIDC only). Do not approve, reject, or modify
     the ten pending `0.0.1-bootstrap` staged submissions as part of this
     workflow. This configuration cannot be done from this repository.
     ([npm trusted publishing docs](https://docs.npmjs.com/trusted-publishers),
     [npm trust docs](https://docs.npmjs.com/cli/v11/commands/npm-trust))
  2. Set the GitHub repository Actions variable
     `NPM_TRUSTED_PUBLISHING_ENABLED=true` (Settings → Secrets and variables →
     Actions → Variables) when publication should occur. On a tag push, until
     it is set, the publish step is skipped with a job-summary note while
     attestations and the GitHub Release still run. For the manual
     existing-release mode it is a hard job gate: if it is not `'true'`, no
     job runs (see below).
  3. For the existing `v1.0.0` release (tag `v1.0.0`, original run
     `49985528305`), use only the manual existing-release mode below. Do not
     rerun the `v1.0.0` tag workflow for publication: a tag-push rerun
     rebuilds the assets with the tag's old workflow snapshot and
     `github-release` would `--clobber` release assets. The manual mode
     publishes the original immutable `v1.0.0` assets without rebuilding.
  No npm account, token, or scope registration is performed by this
  repository or its local verification. Until the trusted-publisher and
  variable prerequisites exist, publication is reported as outstanding rather
  than claimed.

### Publishing existing v1.0.0 release assets (manual, no rebuild)

The `v1.0.0` release assets were built and attested by tag-triggered run
[`49985528305`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/49985528305)
while npm publication was disabled. To publish those exact packages later
without rebuilding, use the isolated `publish-existing-release` job in
[`.github/workflows/release.yml`](../.github/workflows/release.yml), backed by
[`scripts/release/publish-existing-release.mjs`](../scripts/release/publish-existing-release.mjs).
It **never** rebuilds, repacks, regenerates, replaces, or overwrites release
assets; it only reads already-published GitHub Release assets and publishes
the original tarballs through npm trusted publishing (OIDC).

**Dispatch and fail-closed gates.** Run the `Release` workflow manually on
`main` (`refs/heads/main`) with:

| Input | Required value |
| --- | --- |
| `tag` | `v1.0.0` (string, default `v1.0.0`) |
| `publish_existing_release` | `true` (required boolean, default `false`) |
| `confirm_release` | `v1.0.0` exactly (string, default empty) |

Repository variable `NPM_TRUSTED_PUBLISHING_ENABLED` must equal `'true'`.
When every gate passes, only `publish-existing-release` runs:
`build-release` is skipped because `publish_existing_release` is `true`, and
the tag-push `publish` and `github-release` jobs are skipped because the
event is a manual dispatch. If any gate fails, `publish-existing-release` is
skipped and `build-release` is also skipped (the input is still `true`),
while the tag-push jobs remain push-only — fail closed, with no build,
publish, or release job. The build-only manual dry run applies only when `publish_existing_release`
is `false`; it is not a dry run of existing-release publication (which
requires `true` and all gates above).

The job runs on `ubuntu-latest` with a 20-minute timeout, job-level
concurrency group `npm-publish-existing-v1.0.0` (`cancel-in-progress:
false`), no `environment`, checkout with `persist-credentials: false`, Node
`24.24.0` (the script enforces Node major 24), and npm `11.21.3` exactly.
Its permissions are `contents: read` and `id-token: write` only — no
`contents: write` and no `attestations: write`. `NODE_AUTH_TOKEN` and
`NPM_TOKEN` are forbidden in the environment, and the GitHub token used for
read-only GitHub API GETs is stripped from child `npm` and verifier
processes, so `npm publish` authenticates solely through OIDC.

**No release mutation; immutable identity and asset verification.** The
script makes read-only GitHub API GET requests only. It verifies and
downloads the 14 original assets from GitHub Release ID `485891791` (tag
`v1.0.0`, not draft or prerelease) into an empty runner-temp directory; no
release upload or creation, no `gh release`, no `--clobber`, no artifact
upload/download, and no packing step occur.

- **Assets (14):** the ten CLI closure tarballs, the CycloneDX SBOM
  (`changeimpact-cli-1.0.0.cdx.json`), `cli-packages-manifest.json`,
  `license-report.json`, and `SHA256SUMS`.
- **Release identity:** annotated tag `v1.0.0` — ref `refs/tags/v1.0.0`
  points to annotated tag object
  `49ab509f033279fd8133bb29c768a5c87affc45f`, which peels to commit
  `69b2e819505f5548ea9dbdade2b634e4e17137f3`.
- **Asset integrity:** the remote inventory must be exactly those 14 names
  (no missing, extra, or duplicate assets); each downloaded asset's byte size
  and SHA-256 must match the hardcoded release-asset integrity map.
- **Checksums and manifest:** `SHA256SUMS` must list exactly the other 13
  assets with safe relative paths, no duplicates, and matching hashes;
  `cli-packages-manifest.json` must use schema
  `changeimpact-cli-packages@1.0`, version `1.0.0`, and list the ten packages
  in `CLI_CLOSURE` order with matching tarball names, sizes, and hashes.
- **Package closure:** every tarball's SHA-256 must match the hardcoded
  ten-package SHA-256 allowlist, and each tarball's internal
  `package/package.json` must satisfy the release metadata, dependency, and
  ordering rules: exact name, version `1.0.0`, MIT license, not private,
  `publishConfig.access=public`, `engines.node >= 24`, repository
  URL/directory, no `workspace:` ranges, no private server-package
  dependencies, and every internal `@changeimpact/*` dependency pinned to
  `1.0.0` and ordered before its dependents. The existing
  `scripts/release/verify-cli-packages.mjs` verifier is then run against the
  downloaded directory.

**Registry preflight (all ten packages before any publish).** Before the
first publish, the script reads public-registry (`https://registry.npmjs.org/`)
metadata for all ten packages. For each package:

- It must already exist on the public registry; the only allowed published
  versions are `0.0.0-stage` and `1.0.0`.
- If `1.0.0` is absent, the `0.0.0-stage` placeholder must exist and
  `dist-tags.latest` must be `0.0.0-stage`; the package is planned for
  publication.
- If `1.0.0` is present, `dist-tags.latest` must be `1.0.0`, existing
  metadata must match name/version, `dist.integrity` (SHA-512 SRI) and
  `dist.shasum` (SHA-1) must match the original tarball, and the registry
  tarball downloaded from the registry origin must match the original
  tarball's byte size, SHA-256, SHA-512 integrity, and SHA-1 shasum. In
  addition, npm provenance is mandatory before skip: `dist.attestations.url`
  must be a valid URL on the registry origin,
  `dist.attestations.provenance.predicateType` must be
  `https://slsa.dev/provenance/v1`, and fetching the attestation endpoint must
  return an `attestations` array containing a SLSA v1 entry whose single
  subject names the expected package PURL
  (`pkg:npm/%40changeimpact/<name>@1.0.0`) with a SHA-512 subject digest equal
  to the original tarball's SHA-512 hex digest. The bundle is then
  cryptographically verified using the official Sigstore verifier bundled with
  npm CLI 11.21.3 (`sigstore@4.1.1` / `@sigstore/verify@3.1.1`, versions
  asserted at runtime): DSSE signature over the payload, signing certificate
  chain to the Sigstore TUF trusted root, expected Fulcio issuer
  `https://token.actions.githubusercontent.com`, exact GitHub Actions identity
  `https://github.com/Aliahasan399/ChangeImpact/.github/workflows/release.yml@refs/heads/main`,
  and transparency-log inclusion/proof/body. Missing, malformed,
  unsigned/incorrectly signed, untrusted, wrong-issuer/identity, invalid
  transparency-log, wrong-package, or wrong-digest provenance aborts
  preflight; the package is skipped only after all checks pass. (`npm audit
  signatures` was evaluated; npm CLI 11.21.3's pacote path calls
  `sigstore.verify` without certificate issuer/SAN policy, so the script calls
  the same official verifier directly with the explicit policy above; consumers
  should still run `npm audit signatures` as an independent verification.)

Any mismatch, missing placeholder, uncertain or invalid metadata, unexpected
published version, or conflicting `latest` aborts before the first publish.
The script never repairs dist-tags and never force-publishes, unpublishes, or
overwrites. Pending `0.0.1-bootstrap` staged submissions remain untouched:
this mode does not approve, publish, or modify staged submissions.

**Dependency-first publish and verification.** Packages publish in the
topologically verified `CLI_CLOSURE` order: `@changeimpact/core`,
`@changeimpact/repo-intel`, `@changeimpact/analyzer-ts`,
`@changeimpact/git-intel`, `@changeimpact/report`, `@changeimpact/engine`,
`@changeimpact/ai`, `@changeimpact/server-store`,
`@changeimpact/postgres-store`, `@changeimpact/cli`. Each publish candidate
runs `npm publish <original-tarball> --access public --tag latest` from the
downloaded-assets directory via OIDC trusted publishing (no npm token). After
each publish, the script polls the public registry and verifies `1.0.0`
metadata (name, version, `latest=1.0.0`), tarball integrity/shasum/bytes,
the registry tarball download hashes, and that `dist.attestations` is present
on the registry origin with SLSA provenance
(`https://slsa.dev/provenance`). Post-publication verification applies the same
cryptographic Sigstore verification (signature, TUF certificate chain, Fulcio
issuer, exact GitHub Actions identity, transparency-log inclusion/proof, and
in-toto package PURL/SHA-512 digest binding) to every newly published package,
not only to packages skipped during recovery. A summary (immutable release identity,
per-package action, tarball SHA-256, npm attestation link, provenance
explanation, and verification commands) is written to stdout and
`$GITHUB_STEP_SUMMARY`.

**Partial-publication recovery.** The manual mode is idempotent: if a run
fails after some packages were published, rerun the same gated manual
dispatch. The preflight skips every package whose existing `1.0.0` metadata,
registry tarball, and verified SLSA provenance subject digest match the
original release exactly and publishes only the remaining packages in
dependency order. A mismatching existing `1.0.0` or missing/invalid provenance
still aborts rather than being overwritten or skipped.

**Provenance: original build vs npm publication.** The two attestations
answer different questions:

> npm provenance identifies this publication workflow execution. The original build origin is established by the GitHub artifact attestation for release v1.0.0. Consumers should verify both attestations and connect them using the package tarball digest.

- **Original build provenance:** tag-triggered workflow run `49985528305`
  built the assets from tag `v1.0.0` at commit
  `69b2e819505f5548ea9dbdade2b634e4e17137f3`, and its `publish` job created
  GitHub artifact attestations (`actions/attest-build-provenance`) for the
  tarballs, SBOM, manifest, license report, and `SHA256SUMS`. This is what
  establishes the original build origin.
- **npm publication provenance:** the later manual `workflow_dispatch` run
  on `main` publishes those unchanged tarballs with `npm publish` under OIDC.
  Its npm provenance identifies this publication workflow execution —
  `.github/workflows/release.yml` at `refs/heads/main` and the publishing
  `main` commit recorded in the publication summary — not the original tag
  build. The connection to the original release is that the published
  tarball is the original release tarball (verified by the hardcoded SHA-256
  allowlist and the registry integrity/shasum).
- npm provenance alone must never be claimed to prove the original tag
  build; verify both attestations and connect them by the package tarball
  digest.
- Consumer verification commands (run `npm audit signatures` in a project
  where `@changeimpact/cli@1.0.0` is installed, and `gh attestation verify`
  for each downloaded release asset):

  ```sh
  npm audit signatures
  gh attestation verify <downloaded-asset> --repo Aliahasan399/ChangeImpact --signer-workflow Aliahasan399/ChangeImpact/.github/workflows/release.yml
  ```

### Partial npm publication recovery

`publish-cli.mjs` verifies every tarball hash and manifest entry before
publishing the first package, then publishes in dependency order. A network or
registry failure at package _k_ leaves packages 1.._k_-1 published; npm
versions are immutable, so a rerun fails on the first already-published
package. To recover, either publish the remaining manifest tarballs manually
in dependency order with the same `pnpm publish <tarball> --access public
--no-git-checks --provenance --tag latest` invocation, or fix the cause and
release a new version. Already published packages cannot be overwritten.

For the manual existing-release mode, no manual package-by-package recovery
is needed: rerunning the gated manual dispatch skips packages whose published
`1.0.0` matches the original release exactly and resumes the remaining
packages in dependency order (see
[Publishing existing v1.0.0 release assets](#publishing-existing-v100-release-assets-manual-no-rebuild)).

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
