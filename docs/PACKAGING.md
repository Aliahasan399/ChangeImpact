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
  `CLI_VERSION` in `apps/cli/src/index.ts`, and `RELEASE_VERSION` in
  `scripts/release/cli-closure.mjs`.
- Publish flow (implemented in P8-8): npm publication uses **trusted
  publishing (OIDC)** from the tag-triggered GitHub Actions release workflow.
  No long-lived npm token is stored in the repository. Workflow, SBOM,
  checksums, and provenance details are added with P8-8.
- **External prerequisite:** the `@changeimpact` npm scope ownership and the
  trusted-publisher configuration for each of the ten package names must be
  set up by an operator with npm account access before a real publish can
  succeed. No npm account, token, or scope registration is performed by this
  repository or its local verification. Until that exists, publication is
  reported as an outstanding external prerequisite rather than claimed.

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
