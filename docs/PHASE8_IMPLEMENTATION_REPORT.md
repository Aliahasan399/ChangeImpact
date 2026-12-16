# Phase 8 implementation report

Evidence-backed record of Phase 8 (ADR-035). Each section is appended when
its milestone is verified; the final release assessment is added in P8-11.

## P8-6 closure (containers)

- PR #56 merged at `00e4750`; confirmation follow-up PR #57 merged at
  `1d4cdc2` (worker tuning env shared with `worker-github`, separate
  core/GitHub-profile backup/restore commands, queue/egress doc corrections).
- Exact-head CI green on both PRs (12/12 checks on `46173d8`); post-merge CI
  6/6 green on `1d4cdc2`, and 6/6 on `00e4750` after rerunning one known-flaky
  Windows process-tree test leg.
- Hardened smoke on the rebuilt worker image + hardened compose: five
  services healthy, API `/health`, `/ready`, `/metrics` 200, web `/login` 200,
  worker `/readyz` ready, BullMQ `scheduler` queue holds the repeatable
  `scanner` and `retention` jobs.

## P8-7 CLI npm packaging and single-binary evaluation

**Branch:** `feat/phase8-p8-7-cli-packaging` (base `1d4cdc2`).

### Delivered

- Root MIT `LICENSE`; all 15 workspace packages and root bumped to `1.0.0`;
  `CLI_VERSION` bumped to `1.0.0`; `license: "MIT"` on every package.
- Exactly the ten-package CLI closure is un-privatized with `repository`,
  `homepage`, `bugs`, `engines.node >= 24`, `publishConfig.access: "public"`,
  descriptions/keywords, and publish `files` excluding source maps and
  `.tsbuildinfo`. `@changeimpact/github`, `api`, `worker`, `web`, and
  `observability` remain private.
- `apps/cli/README.md` with install/usage/offline/exit-code notes.
- Packaging scripts under `scripts/release/`:
  `pack-cli.mjs`, `verify-cli-packages.mjs`, `smoke-install-cli.mjs`, with
  the closure definition in `cli-closure.mjs`.
- CI `clean-install` matrix job (Ubuntu, Windows, Intel macOS `macos-15-intel`
  + Node 24) that builds, packs, verifies, and clean-room installs the
  tarballs, then exercises the installed bin. (Hosted arm64 `macos-latest`
  jobs could not acquire a runner on 2026-12-16; the Intel macOS image
  provides the macOS clean-install leg.)
- Contract test `test/release-packaging.test.ts`.
- Documentation: [`docs/PACKAGING.md`](PACKAGING.md), ADR-035 A20.

### Verification evidence

Local Windows (`Node v26.5.0`, pnpm 11.9.0; CI Node 24 is authoritative):

- `pnpm build`: 15/15 tasks successful.
- `node scripts/release/pack-cli.mjs release-artifacts/cli`: 10 tarballs,
  total 362,883 bytes (CLI tarball 28,517 bytes); manifest SHA-256 recorded.
- `node scripts/release/verify-cli-packages.mjs release-artifacts/cli`:
  verified; LICENSE present in every tarball, no workspace ranges, no
  maps/tsbuildinfo/sources/tests.
- `node scripts/release/smoke-install-cli.mjs release-artifacts/cli`: clean
  npm install (~31 s), `--version` `1.0.0`, deterministic scan (2 files,
  3,417 bytes), git-backed `analyze --worktree` produced 1 finding, dynamic
  `@changeimpact/postgres-store` import ok, no private packages installed.
- Targeted Vitest + lint/typecheck/CI evidence recorded in the execution
  ledger after the commit.

### First independent review (CHANGES REQUIRED → fixed)

- **Medium — emitted report tool versions:** `TOOL_VERSION`,
  `ANALYZER_TS_VERSION`, `REPO_INTEL_VERSION`, and `GIT_INTEL_VERSION` were
  still `0.1.0` even though packages/CLI were `1.0.0`. All four constants are
  now `1.0.0`; golden scan/change/impact fixtures were updated, and the
  contract test asserts all four constants against `RELEASE_VERSION`.
- **High (found by first CI run) — POSIX npm bin symlink:** executing
  `node_modules/.bin/changeimpact` printed nothing on Ubuntu/macOS because
  the direct-invocation guard compared `import.meta.url` with the unresolved
  symlink path. The guard now resolves `realpath` before comparing; the
  clean-install smoke on all three OSes exercises the installed bin.
- **Low — script/docs hygiene:** smoke script now separates positional/flag
  parsing (works with bare `--keep`), `--keep` alone against failure retention
  was removed in favor of always cleaning up unless `--keep`; docs avoid
  claiming the P8-8 release workflow already exists; tarball sizes refreshed.
- Re-verified locally: affected golden tests
  (`fixture-c`/`fixture-d`/`fixture-e`, `repo-intel/scan`,
  `release-packaging`) 30 passed + 1 skipped; pack/verify/clean-room smoke
  green.
- **CI follow-up on `c2eeb68`:** `packages/report/test/change-report.test.ts`
  still asserted the emitted `tool.version` was `0.1.0` (updated to `1.0.0`);
  the macOS clean-install leg failed on `analyze` because the Git ABI gate
  intentionally supports Windows/Linux only (ADR-030). The smoke now skips
  only the git-backed analyze on macOS and still verifies the installed bin,
  deterministic scan, and Prisma dynamic import there; macOS's limitation is
  documented in the CLI README and PACKAGING.md. Ubuntu clean-install passed
  on `c2eeb68`, confirming the symlink fix. Report + packaging tests: 32
  passed (27 in `packages/report/test` + 5 in `test/release-packaging.test.ts`).
- **Runner availability follow-up:** hosted `macos-latest` (arm64) clean-install
  jobs on `ac09564` were cancelled twice without acquiring a runner
  ("not acquired by Runner ... after multiple attempts", capacity notice).
  The clean-install matrix now targets `macos-15-intel` for the macOS leg;
  all other 17 checks on `ac09564` were green.

### Single-binary evaluation (measured; decision: npm primary)

Prototype built locally with `esbuild@0.28.2` (temporary, not a project
dependency) and Node `v26.5.0` `--build-sea`:

| Check | Normal npm CLI | Single executable (SEA) |
| --- | --- | --- |
| Artifact size | 28,517 B CLI tarball (362,883 B closure before external deps) | 19,283,613 B JS bundle; 123,479,880 B executable |
| `--version` | `1.0.0` | `1.0.0` |
| Cold start (15 runs, spawn-to-exit, local Windows, noisy) | median 833.4 ms, p95 2057.1 ms | median 611.2 ms, p95 1002.2 ms |
| `scan` on typed fixture (`Map`, interfaces, async functions, type refs) | 9 edges | **7 edges** — missing `symbol-reference`/`type-reference` edges |
| Dynamic PostgreSQL store path | reached expected `P1001` connection error | **crashed**: `path` argument received `undefined` from bundled Prisma `import.meta.url` |

**Decision:** npm remains the primary and only v1 distribution. The SEA
prototype fails *analysis parity* (not only packaging/startup): the
TypeScript compiler API needs its on-disk library `.d.ts` files, and the
generated Prisma client relies on `import.meta.url` plus a dynamic runtime
WASM import. A single-file bundle silently loses type edges, violating the
determinism/evidence contract. Revisit after Node 24 LTS supports a stable
embedded-asset/VFS workflow with cross-platform parity verification. Full
method and caveats: [`docs/PACKAGING.md`](PACKAGING.md).

## P8-8 Supply chain: pinned actions, license audit, SBOM, provenance, release workflow

**Branch:** `feat/phase8-p8-8-supply-chain` (base `c7dac9d`, P8-7 merge).

### Delivered

- All third-party GitHub Actions pinned to full 40-hex commit SHAs in
  `ci.yml` and the new `release.yml`, enforced by contract tests.
- `release.yml`: tag-triggered `v*.*.*` release workflow; manual
  `workflow_dispatch` runs only the `build-release` verification job (never
  publish/release). Jobs: `build-release` (build, lint/typecheck, tag↔version
  check, frozen audit, pack/verify, license audit, SBOM, clean-room smoke,
  checksums, artifact upload), `publish` (checksum verification, GitHub
  provenance attestations via pinned `actions/attest-build-provenance`,
  OIDC trusted-publishing npm step gated on repository variable
  `NPM_TRUSTED_PUBLISHING_ENABLED`), `github-release` (contents: write only;
  re-verifies checksums; creates or idempotently updates the release assets).
  `id-token: write` exists only in the `publish` job; no long-lived npm token.
- Scripts: `audit-licenses.mjs` (production dependency license gate with
  documented sharp/libvips exception and deterministic report),
  `generate-sbom.mjs` (CycloneDX 1.6 via pinned
  `@cyclonedx/cyclonedx-npm@7.0.1`, workspace tarball SHA-256 hashes and
  closure metadata attached), `generate-checksums.mjs` (generate + `--verify`),
  `check-release-tag.mjs`, `publish-cli.mjs` (preflight all hashes, then
  `pnpm publish --provenance` in dependency order).
- CI `supply-chain` job runs `pnpm audit --prod --audit-level high`, build,
  tag check, pack/verify, license audit, SBOM, and checksum verification on
  every push/PR.
- `pnpm-workspace.yaml` override `effect: 3.22.1` for
  GHSA-7589-6fvf-x4pw (Prisma's `@prisma/config@7.10.1` pinned 3.20.0);
  root devDependency `@cyclonedx/cyclonedx-npm: 7.0.1`.
- Docs: `docs/PACKAGING.md` release/supply-chain/operator-prerequisite
  section; ADR-035 A21; ledger.

### Verification evidence (local, Windows)

- `pnpm install --no-frozen-lockfile --store-dir ...` then
  `pnpm install --frozen-lockfile --offline`: lockfile consistent.
- `pnpm audit --prod --audit-level high`: **No known vulnerabilities found**
  (effect resolved to 3.22.1).
- `pnpm --filter @changeimpact/postgres-store generate` and
  `prisma migrate deploy` succeed with the override; generated client
  unchanged.
- `audit-licenses.mjs`: 139 production dependencies, 0 failures, 1 documented
  exception (`@img/sharp-win32-x64`), 46 uninstalled optional platform
  packages skipped; licenses MIT 102, Apache-2.0 14, ISC 14, BSD-3-Clause 6,
  0BSD 1, CC-BY-4.0 1, composite LGPL sharp 1.
- `generate-sbom.mjs`: CycloneDX 1.6, 62 components, all 10 workspace
  tarballs matched with SHA-256 hashes and closure manifest hash.
- `publish-cli.mjs --dry-run`: all 10 tarballs preflighted and accepted by
  `pnpm publish --dry-run` in dependency order.
- Full release-asset sequence in `release-artifacts/release`: pack (10
  tarballs) → verify → license report → SBOM → clean-room smoke (18.3 s,
  version 1.0.0, deterministic scan, analyze 1 finding, Prisma import ok) →
  `SHA256SUMS` (13 files) → `--verify`: all green.
- `pnpm typecheck`: 30/30; `pnpm lint` clean; contract tests 7/7; both
  workflow YAML files parse.
- Release-workflow `workflow_dispatch` dry run (build-release only) is run
  on `main` immediately after merge and recorded in the ledger.
- Real npm publication is **not** attempted: `@changeimpact` scope ownership
  and trusted-publisher configuration are external operator prerequisites;
  the publish step remains disabled until the repository variable is set.
