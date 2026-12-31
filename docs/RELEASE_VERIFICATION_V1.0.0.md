# ChangeImpact v1.0.0 release verification

Read-only verification of the published npm packages, original GitHub Release,
provenance records, and installed CLI. No registry state, release asset, tag,
workflow, repository variable, or package manifest was modified.

- Repository: <https://github.com/Aliahasan399/ChangeImpact>
- Verified main commit: `f0d22a6829ff3591530bd5de6c06c18bea90ca1b` (`origin/main`)
- npm organization: <https://www.npmjs.com/org/changeimpact>

## Verification timestamps

| Check | Timestamp (UTC) |
| --- | --- |
| Public npm registry + GitHub Release/tag/run inventory | `2026-12-31T15:11:24.161Z` |
| Cryptographic verification of all ten npm SLSA provenance bundles | `2026-12-31T15:14:33.493Z` |
| GitHub artifact attestation verification (14 release assets) | `2026-12-31` (same verification window) |
| Clean-room install + CLI scan/changes/analyze sample | `2026-12-31T15:23:30Z` |

## Release overview

| Field | Value |
| --- | --- |
| Release version | `1.0.0` |
| GitHub Release | [`485891791`](https://github.com/Aliahasan399/ChangeImpact/releases/tag/v1.0.0) (`v1.0.0`, not draft, not prerelease) |
| Annotated tag object | `49ab509f033279fd8133bb29c768a5c87affc45f` (`refs/tags/v1.0.0`) |
| Peeled source commit | `69b2e819505f5548ea9dbdade2b634e4e17137f3` |
| Original build workflow run | [`49985528305`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/49985528305) — success (tag push, 14 asset attestations, npm publishing disabled at that time) |
| Initial publication attempt (visibility failure) | [`50489786226`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50489786226) — npm accepted `@changeimpact/core@1.0.0`, but verification failed before malware-scanning visibility delay elapsed |
| Successful publication workflow run | [`50502228941`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941) — success (`publish-existing-release`, job [`155827891291`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941/job/155827891291), 2026-12-19 15:01:35Z–15:34:21Z; verified/skipped core, published the remaining nine) |
| Post-merge CI on verified main | [`50501354367`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50501354367) — success; commit check-runs: 12 success, 3 skipped |
| Final PR #68 CI (visibility recovery fix) | [`50499733444`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50499733444) — 22/22 success |

The successful publication job's final Markdown summary is preserved in the job
log [job `155827891291`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941/job/155827891291) (also written to `$GITHUB_STEP_SUMMARY` by the workflow). It records the immutable release identity, the ten package actions (one `skipped`, nine `published`), each tarball SHA-256, each npm attestation link, the provenance distinction, and verification commands.

## Phase 1 verification results

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| 1 | All ten `@changeimpact` packages have `1.0.0` | Pass (10/10) | Registry packument GETs below |
| 2 | All ten `dist-tags.latest` equal `1.0.0` | Pass (10/10) | Registry packument GETs below |
| 3 | Ten registry tarball SHA-256 hashes match original `v1.0.0` assets | Pass (10/10) | Hardcoded allowlist, `SHA256SUMS`, and downloaded tarball bytes |
| 4 | All ten npm provenance records exist | Pass (10/10 SLSA v1 bundles) | Attestation URLs below |
| 5 | Original GitHub build attestations remain available | Pass (14/14) | `gh attestation verify` exit 0; GitHub attestation API |
| 6 | GitHub Release contains the 14 expected assets | Pass (14/14, no extras) | [Release `485891791`](https://github.com/Aliahasan399/ChangeImpact/releases/tag/v1.0.0), sizes and digests below |
| 7 | `v1.0.0` annotated tag unchanged | Pass | `49ab509f...` → `69b2e81...` |
| 8 | Successful publishing workflow run documented | Pass | [`50502228941`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941) |
| 9 | Final successful job summary preserved as evidence | Pass | [Job `155827891291` log](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941/job/155827891291) |
| 10 | No package version or artifact unexpectedly modified | Pass | Registry metadata, integrity/shasum, SHA-256, release inventory, and tag identity all match the reviewed release digests |

## Ten published npm packages

All ten rows were verified with `dist-tags.latest=1.0.0`, version `1.0.0`
present, downloaded registry tarball SHA-256 equal to both the hardcoded
allowlist and the original release asset hash, `dist.integrity` (SHA-512 SRI)
and `dist.shasum` (SHA-1) matching the downloaded bytes, and a SLSA v1
provenance attestation endpoint returning a bundle.

| Package | Version / npm page | Registry packument | Release tarball SHA-256 | npm provenance |
| --- | --- | --- | --- | --- |
| `@changeimpact/core` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/core/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fcore) | `1abcc5695736bd4c1303a69d376e1abc4006d879061a8de8531904e41de67817` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fcore@1.0.0) |
| `@changeimpact/repo-intel` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/repo-intel/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2frepo-intel) | `76df2d9c2a7d8fff89ea21f65d3c683bdfc6ae446ddb26a6280c7e06bccb7ec7` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2frepo-intel@1.0.0) |
| `@changeimpact/analyzer-ts` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/analyzer-ts/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fanalyzer-ts) | `f32a386cfc2355c9bfbebf709dd20fffa22148c5d467622f43c6bedf80c49839` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fanalyzer-ts@1.0.0) |
| `@changeimpact/git-intel` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/git-intel/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fgit-intel) | `0ca96ead1bf410d4b748933e85cb6b406be2440c290e9987696dee2311685500` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fgit-intel@1.0.0) |
| `@changeimpact/report` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/report/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2freport) | `42fe958de7a25ff07b35a24ae01548128a9d2d0f90390955c56a957fd2f99ef8` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2freport@1.0.0) |
| `@changeimpact/engine` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/engine/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fengine) | `b4dbdd2bc17663f526adf080f7534bdca3c32aa97cd373df74a147e4cec44970` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fengine@1.0.0) |
| `@changeimpact/ai` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/ai/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fai) | `c33cdadc2d7496e77a0add09cb46abccf86774b99f31df24b1e679298f6a1d48` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fai@1.0.0) |
| `@changeimpact/server-store` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/server-store/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fserver-store) | `2c4ff0e27dad0d06ddc848646cfb6adbf5555f7bae64ddcf87157e1955ebe06c` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fserver-store@1.0.0) |
| `@changeimpact/postgres-store` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/postgres-store/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fpostgres-store) | `ea3d5ffb86d8d42c083822bdce65c48ce62fc88a6097027f5e097fa9a26cdfd2` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fpostgres-store@1.0.0) |
| `@changeimpact/cli` | `1.0.0` · [npm](https://www.npmjs.com/package/@changeimpact/cli/v/1.0.0) | [packument](https://registry.npmjs.org/@changeimpact%2fcli) | `54513123d998101dc3bc2dddacffe5963c82d56a750575c85e68ce5e88ac859a` | [SLSA v1](https://registry.npmjs.org/-/npm/v1/attestations/@changeimpact%2fcli@1.0.0) |

Every attestation subject name is `pkg:npm/%40changeimpact/<name>@1.0.0` and
its SHA-512 subject digest equals the downloaded registry tarball digest.

## npm provenance and Sigstore verification

The publication job [`50502228941`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941)
used Node `24.24.0` and npm `11.21.3` with OIDC trusted publishing and the
official Sigstore verifier bundled with npm (`sigstore@4.1.1`,
`@sigstore/verify@3.1.1`) and TUF trust-root validation. Its policy requires:

- DSSE signature and signing-certificate chain to the Sigstore TUF trusted root.
- Fulcio issuer `https://token.actions.githubusercontent.com`.
- Exact GitHub Actions workflow identity
  `https://github.com/Aliahasan399/ChangeImpact/.github/workflows/release.yml@refs/heads/main`.
- Transparency-log inclusion/proof verification.
- In-toto SLSA v1 statement with one subject naming the exact npm PURL and
  SHA-512 digest of the package artifact.

Read-only re-verification on `2026-12-31T15:14:33.493Z` fetched all ten public
attestation bundles and ran the same official `sigstore@4.1.1` /
`@sigstore/verify@3.1.1` verifier with the same issuer/SAN/TUF/tlog policy from
the local npm installation (npm CLI `11.17.0`, which bundles those exact
verifier versions; the production wrapper's npm `11.21.3` assertion was not
bypassed or modified — this local check invoked the bundled verifier directly).
All ten bundles verified and matched their expected issuer, identity, PURL, and
SHA-512 subject digest. `npm audit signatures` is also available as an
independent consumer check, though npm's pacote path does not enforce the
certificate issuer/SAN policy used by this repository's verifier.

## Original GitHub build provenance

The original tag-triggered build run
[`49985528305`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/49985528305)
attested the 14 release assets with pinned `actions/attest-build-provenance`.
All 14 downloaded assets from [Release `485891791`](https://github.com/Aliahasan399/ChangeImpact/releases/tag/v1.0.0)
passed `gh attestation verify <asset> --repo Aliahasan399/ChangeImpact --signer-workflow Aliahasan399/ChangeImpact/.github/workflows/release.yml` (exit 0 for each asset). The GitHub attestation API returned one attestation bundle for the sampled CLI tarball digest. The release inventory and asset hashes remain exactly:

| Asset | Bytes | SHA-256 | API inventory match |
| --- | ---: | --- | --- |
| `SHA256SUMS` | 1254 | `d7a434468e9f7437efeff7628ded7f2fbfb915ca3e503e43d881e7903192de18` | Pass |
| `changeimpact-ai-1.0.0.tgz` | 36085 | `c33cdadc2d7496e77a0add09cb46abccf86774b99f31df24b1e679298f6a1d48` | Pass |
| `changeimpact-analyzer-ts-1.0.0.tgz` | 17076 | `f32a386cfc2355c9bfbebf709dd20fffa22148c5d467622f43c6bedf80c49839` | Pass |
| `changeimpact-cli-1.0.0.cdx.json` | 29797 | `6764f341518c12cc0ac654997979c354a03246a7e42100a435891e6ac0fbdd93` | Pass |
| `changeimpact-cli-1.0.0.tgz` | 28756 | `54513123d998101dc3bc2dddacffe5963c82d56a750575c85e68ce5e88ac859a` | Pass |
| `changeimpact-core-1.0.0.tgz` | 17060 | `1abcc5695736bd4c1303a69d376e1abc4006d879061a8de8531904e41de67817` | Pass |
| `changeimpact-engine-1.0.0.tgz` | 36688 | `b4dbdd2bc17663f526adf080f7534bdca3c32aa97cd373df74a147e4cec44970` | Pass |
| `changeimpact-git-intel-1.0.0.tgz` | 50454 | `0ca96ead1bf410d4b748933e85cb6b406be2440c290e9987696dee2311685500` | Pass |
| `changeimpact-postgres-store-1.0.0.tgz` | 132651 | `ea3d5ffb86d8d42c083822bdce65c48ce62fc88a6097027f5e097fa9a26cdfd2` | Pass |
| `changeimpact-repo-intel-1.0.0.tgz` | 8141 | `76df2d9c2a7d8fff89ea21f65d3c683bdfc6ae446ddb26a6280c7e06bccb7ec7` | Pass |
| `changeimpact-report-1.0.0.tgz` | 20258 | `42fe958de7a25ff07b35a24ae01548128a9d2d0f90390955c56a957fd2f99ef8` | Pass |
| `changeimpact-server-store-1.0.0.tgz` | 23685 | `2c4ff0e27dad0d06ddc848646cfb6adbf5555f7bae64ddcf87157e1955ebe06c` | Pass |
| `cli-packages-manifest.json` | 2451 | `485117deefd05fe58cba597271b5d2d145c76ca33a3eb08ae9a8723fc263b98e` | Pass |
| `license-report.json` | 24249 | `d1103800508125881c78d906b9d115a6e63dd9e20ce1a1bebbd38ae966976907` | Pass |

## Original build provenance vs npm publication provenance

> npm provenance identifies this publication workflow execution. The original build origin is established by the GitHub artifact attestation for release v1.0.0. Consumers should verify both attestations and connect them using the package tarball digest.

- **Original build provenance:** GitHub artifact attestations from tag-triggered
  run `49985528305` establish that the 14 assets were built from tag `v1.0.0`
  at commit `69b2e81...`.
- **npm publication provenance:** npm attestations from manual run
  `50502228941` (main commit `f0d22a6...`) identify the later OIDC publication
  workflow execution, not the original tag build.
- **Connection:** the exact tarball SHA-256/SHA-512/SHA-1 digests link each
  published npm package to the original GitHub Release asset. Neither
  attestation replaces the other.

See [docs/PACKAGING.md](PACKAGING.md) for the publishing architecture and
[docs/CLEAN_INSTALL.md](CLEAN_INSTALL.md) for clean-room source verification.

## Successful GitHub workflow runs

| Run | Event / branch | Result | Notes |
| --- | --- | --- | --- |
| [`49985528305`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/49985528305) | push `v1.0.0` | success | Original build, 14 asset attestations, GitHub Release `485891791` |
| [`50502228941`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941) | `workflow_dispatch` `main` | success | Final publication: core verified/skipped, remaining nine published; [job `155827891291`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50502228941/job/155827891291) |
| [`50501354367`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50501354367) | push `main` (`f0d22a6`) | success | Post-merge CI, including `clean-install` Ubuntu/Windows/Intel macOS |
| [`50499733444`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50499733444) | PR #68 | success | 22/22 checks; visibility deadline + provenance availability hardening |

The earlier failed run [`50489786226`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50489786226)
is retained as the root-cause evidence for npm publish-time malware-scanning
visibility delay; PR #68 fixed the premature failure without republishing core.

## Clean-install and CLI startup verification

- **CI matrix:** the `clean-install` job on run
  [`50501354367`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50501354367)
  and PR #68 run
  [`50499733444`](https://github.com/Aliahasan399/ChangeImpact/actions/runs/50499733444)
  passed on `ubuntu-latest`, `windows-latest`, and `macos-15-intel` with Node 24
  using the verified release tarballs and clean-room `npm install`.
- **Published-package clean-room install (local, 2026-12-31):** an isolated
  temporary project with no workspace links ran
  `npm install @changeimpact/cli@1.0.0 --no-audit --no-fund --no-package-lock`
  (58 packages added, exit 0) on Node `26.5.0` / npm `11.17.0`. CI Node 24
  remains authoritative.
- **CLI startup:**
  - `changeimpact --version` → `1.0.0`
  - `changeimpact --help` → lists `scan`, `init`, `changes`, `analyze`, `ai`,
    `explain`, `server`, and `help`.

## Repository scanning, Git change detection, and impact analysis sample

A deterministic, self-contained two-commit sample (two JavaScript files plus
one `data/config.json`) was run through the published CLI in the clean-room
install. Repeated runs produced byte-identical JSON for all three reports
(`scan`, `changes`, `analyze`). Full reproduction steps are in
[docs/DEMO.md](DEMO.md).

### Repository scanning

Command: `changeimpact scan . --format json --out scan.json --no-network`

| Metric | Observed |
| --- | --- |
| JavaScript files | 2 |
| Symbols | 2 |
| Dependency edges | 3 (1 import, 2 call expressions) |
| Unresolved imports | 0 |
| Unsupported-file gaps | 1 (`unsupported-file`: `Unsupported file extension .json.`) |

The JSON report schema is `graph-summary@1.0` (`tool.version=1.0.0`). Running
the same scan twice produced identical output (SHA-256
`2257978bfcf8c7c5a3424509808eb8bfcf08bd4014efc6bbc73f7c271ed97911f`).

### Git change detection

Two commits on `main`: base `29c4c2fedeab314411092b0d887ce64e40d86dd2`
(`compute(value) { return value + 1; }`) and head
`078de27dc7326126db872a78be7ce015e9e21e48` (`+ 1` → `+ 2` in `src/a.js`).
Command: `changeimpact changes . --base <base-oid> --head HEAD --format json --out changes.json --no-network`

| Metric | Observed |
| --- | --- |
| Modified files | 1 (`src/a.js`, `kind: modified`) |
| Hunks | 1 |
| Changed symbols | 1 (`body-changed`, `compute`, confirmed via `signature-hash`) |
| Change-report gaps | 0 (`scan.gapCount=0`) |

`HEAD~1` is intentionally rejected by `validateRef` (Git reference syntax
guard); pass explicit 40-hex commit OIDs or plain refs such as `HEAD` and a
branch/tag name.

### Impact analysis

Command: `changeimpact analyze . --base <base-oid> --head HEAD --format json --out impact.json --no-network`
(also verified `--format md` and `--fail-on medium` exiting 1).

| Metric | Observed |
| --- | --- |
| Findings | 2 (direct file `src/b.js`, direct symbol `run`, both `confirmed`, confidence `0.95`) |
| Risk assessments | 2, both `medium` (`score: 32`, `risk-model/0.1`, mode `full`) |
| Evidence | 2 impact edge evidence rows (import-specifier + call-expression) plus 1 changed-symbol evidence ID used by `changeSeverity` = 3 distinct evidence identifiers in the analysis |
| Incomplete/partial analysis | No (`partial: false`, `gaps: []`) |
| Supplied coverage artifact | No (`coverage.status: "not-provided"`) |
| Test gaps | 2 (`no-mapping`, `coverageState: "not-provided"`), recommendations 0 |

Why the test gaps are expected: this deliberately small sample has no test
files and no Istanbul/V8 coverage artifact was supplied with `--coverage`. With
no test-to-code mapping, the engine reports `no-mapping` test gaps and gives
the `testGap` factor its full normalized value (`1`, contribution `0.17` of the
medium score). These findings describe missing evidence, not a failing test
suite, and are expected for a small sample with no tests or coverage.

Manual clean-room smoke tests and this small deterministic sample are **not**
exhaustive production testing. The CI matrix, unit/integration/e2e gates,
clean-install smoke, load gate, and provenance verification together provide
the broader release evidence.

## Known warnings and limitations

- Static analysis does not prove runtime execution; relationships are
  deterministic and evidence-backed, not dynamic traces.
- JavaScript/TypeScript only; `.json` files in the sample are reported as
  unsupported-file gaps. Non-literal dynamic imports/requires, framework DI,
  and per-package nested `tsconfig` project references are not fully modeled
  (see README limitations and architecture ADRs).
- Git-backed `changes` and `analyze` require Git 2.50+ on Linux and 2.55+ on
  Windows; macOS Git analysis is unsupported by the ADR-030 ABI gate (the
  clean-install smoke skips that step on macOS).
- Risk scoring is provisional (`risk-model/0.1`): an explainable relative
  ranking, not a failure probability or security severity.
- The publication job log includes a Node.js `punycode` deprecation warning
  emitted by action post-processing tooling; it did not affect job success.
- The ten `0.0.1-bootstrap` staged npm submissions remain pending and
  untouched; they are staged submissions, not published package versions.
