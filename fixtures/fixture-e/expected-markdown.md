# ChangeImpact analysis

Static analysis only: affected components *may* be affected — nothing here proves runtime execution. Risk scores are provisional (`risk-model/0.1`): relative explainability aids, not failure probabilities, security severities, or cross-repository benchmarks.

## Summary

- Base: `14d674e798bb4f2c994ad20a123719d21c716741`  Head: `14c071200abd221caa32306fad229a4246bc95da`  Comparison: direct
- Git: GIT_VERSION
- Files changed: 3  Symbol changes: 3  Hunks: 3
- Findings: 17  Evidence: 21  Seeds: 5  Visited nodes: 22
- Risk assessments: 11 (bands: high=1, medium=10; model risk-model/0.1, mode full)
- Coverage: valid  Recommended tests: 8  Test gaps: 10
- Gaps: 1

## Changes

- modified src/legacy.ts (1 hunks)
- modified src/lib/util.ts (1 hunks)
- modified src/unrelated.ts (1 hunks)

## Changed symbols

- symbol-deleted src/legacy.ts (confirmed: deleted-lines)
- signature-changed src/lib/util.ts (probable: same-name-kind-only)
- body-changed src/unrelated.ts (confirmed: signature-hash)


## Impact findings

- transitive file src/app.ts (depth 2, confirmed 0.95) via edge:file:src/service.ts-\>file:src/lib/util.ts:import:21 → edge:file:src/app.ts-\>file:src/service.ts:import:24
- transitive symbol src/app.ts (depth 2, confirmed 0.95) via edge:symbol:src/service.ts\#service@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:84 → edge:symbol:src/app.ts\#value@94:variable-\>symbol:src/service.ts\#service@39:function:call:102
- test-only file src/core.test.ts (depth 2, confirmed 0.95) via edge:file:src/core.ts-\>file:src/lib/util.ts:import:21 → edge:file:src/core.test.ts-\>file:src/core.ts:import:53
- direct file src/core.ts (depth 1, confirmed 0.95) via edge:file:src/core.ts-\>file:src/lib/util.ts:import:21
- direct symbol src/core.ts (depth 1, confirmed 0.95) via edge:symbol:src/core.ts\#core@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:81
- test-only file src/feature.test.ts (depth 1, confirmed 0.95) via edge:file:src/feature.test.ts-\>file:src/unrelated.ts:import:26
- test-only symbol src/feature.test.ts (depth 1, confirmed 0.95) via edge:symbol:src/feature.test.ts\#featureMarker@58:variable-\>symbol:src/unrelated.ts\#unrelated@0:function:call:74
- transitive file src/feature.ts (depth 2, confirmed 0.95) via edge:file:src/core.ts-\>file:src/lib/util.ts:import:21 → edge:file:src/feature.ts-\>file:src/core.ts:import:21
- transitive symbol src/feature.ts (depth 2, confirmed 0.95) via edge:symbol:src/core.ts\#core@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:81 → edge:symbol:src/feature.ts\#feature@35:function-\>symbol:src/core.ts\#core@39:function:call:80
- direct file src/gone-user.ts (depth 1, confirmed 0.95) via edge:file:src/gone-user.ts-\>file:src/legacy.ts:import:27
- public-surface file src/index.ts (depth 2, confirmed 0.95) via edge:file:src/core.ts-\>file:src/lib/util.ts:import:21 → edge:file:src/index.ts-\>file:src/core.ts:re-export:21
- direct file src/legacy-user.ts (depth 1, confirmed 0.95) via edge:file:src/legacy-user.ts-\>file:src/legacy.ts:import:21
- test-only file src/service.test.ts (depth 2, confirmed 0.95) via edge:file:src/service.ts-\>file:src/lib/util.ts:import:21 → edge:file:src/service.test.ts-\>file:src/service.ts:import:71
- direct file src/service.ts (depth 1, confirmed 0.95) via edge:file:src/service.ts-\>file:src/lib/util.ts:import:21
- direct symbol src/service.ts (depth 1, confirmed 0.95) via edge:symbol:src/service.ts\#service@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:84
- test-only file src/unrelated.test.ts (depth 1, confirmed 0.95) via edge:file:src/unrelated.test.ts-\>file:src/unrelated.ts:import:26
- test-only symbol src/unrelated.test.ts (depth 1, confirmed 0.95) via edge:symbol:src/unrelated.test.ts\#unrelatedMarker@58:variable-\>symbol:src/unrelated.ts\#unrelated@0:function:call:76

## Risk by finding

### file src/app.ts — medium 43 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 0.0000 | 0.0000 | 0.2200 | 0.0000 |  |
| transitiveReach | 0.0000 | 0.0000 | 0.1800 | 0.0000 |  |
| testGap | 1.0000 | 1.0000 | 0.1700 | 0.1700 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### symbol src/app.ts — medium 43 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 0.0000 | 0.0000 | 0.2200 | 0.0000 |  |
| transitiveReach | 0.0000 | 0.0000 | 0.1800 | 0.0000 |  |
| testGap | 1.0000 | 1.0000 | 0.1700 | 0.1700 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### file src/core.ts — medium 47 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 3.0000 | 0.3526 | 0.2200 | 0.0776 | a4a9e7bd585c12f6991b1920ad4a9f79f1feae8ce43722ea6568cfb89b20ab3a, b2a5c2a740eb937d50cb67e7b0a70afdf024063540e01051431abe968f2df2d6, 3d22e85379ecafe9b76429a2b7dc65f70d3b84a687a20f551ef8c4348ac4c916 |
| transitiveReach | 4.0000 | 0.2589 | 0.1800 | 0.0466 | 0d8465177f32e6eabb915951ceebcd11350d58d37685f6dc7dda8574feb6aac6, a4a9e7bd585c12f6991b1920ad4a9f79f1feae8ce43722ea6568cfb89b20ab3a, b2a5c2a740eb937d50cb67e7b0a70afdf024063540e01051431abe968f2df2d6, 3d22e85379ecafe9b76429a2b7dc65f70d3b84a687a20f551ef8c4348ac4c916 |
| testGap | 0.5000 | 0.5000 | 0.1700 | 0.0850 | a4a9e7bd585c12f6991b1920ad4a9f79f1feae8ce43722ea6568cfb89b20ab3a |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### symbol src/core.ts — medium 42 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 1.0000 | 0.1763 | 0.2200 | 0.0388 | 4380ec648055b94a633c5f1ada670d36d19299128c64d31d489111364e97d3f0 |
| transitiveReach | 2.0000 | 0.1767 | 0.1800 | 0.0318 | 77ad5a3f0397b98e5bc27652fbc6548d3834191827be2b4704dbfe83a935bf95, 4380ec648055b94a633c5f1ada670d36d19299128c64d31d489111364e97d3f0 |
| testGap | 0.5000 | 0.5000 | 0.1700 | 0.0850 | a4a9e7bd585c12f6991b1920ad4a9f79f1feae8ce43722ea6568cfb89b20ab3a |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### file src/feature.ts — medium 45 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 2.0000 | 0.2794 | 0.2200 | 0.0615 | 0d8465177f32e6eabb915951ceebcd11350d58d37685f6dc7dda8574feb6aac6, a5945df572ea471f9c7fd9329d95b81e31da86cc1aac0a190f36024b17e9ed87 |
| transitiveReach | 2.0000 | 0.1767 | 0.1800 | 0.0318 | 0d8465177f32e6eabb915951ceebcd11350d58d37685f6dc7dda8574feb6aac6, a5945df572ea471f9c7fd9329d95b81e31da86cc1aac0a190f36024b17e9ed87 |
| testGap | 0.5000 | 0.5000 | 0.1700 | 0.0850 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 3.0000 | 0.4553 | 0.0500 | 0.0228 |  |

### symbol src/feature.ts — medium 42 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 1.0000 | 0.1763 | 0.2200 | 0.0388 | 77ad5a3f0397b98e5bc27652fbc6548d3834191827be2b4704dbfe83a935bf95 |
| transitiveReach | 1.0000 | 0.1115 | 0.1800 | 0.0201 | 77ad5a3f0397b98e5bc27652fbc6548d3834191827be2b4704dbfe83a935bf95 |
| testGap | 0.5000 | 0.5000 | 0.1700 | 0.0850 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 3.0000 | 0.4553 | 0.0500 | 0.0228 |  |

### file src/gone-user.ts — medium 46 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 1.0000 | 1.0000 | 0.2800 | 0.2800 | 124c4c06e6043377e9f01b87da46a085f55b99deece1344b50015affebbb3f66 |
| fanIn | 0.0000 | 0.0000 | 0.2200 | 0.0000 |  |
| transitiveReach | 0.0000 | 0.0000 | 0.1800 | 0.0000 |  |
| testGap | 1.0000 | 1.0000 | 0.1700 | 0.1700 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### file src/index.ts — high 53 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 0.0000 | 0.0000 | 0.2200 | 0.0000 |  |
| transitiveReach | 0.0000 | 0.0000 | 0.1800 | 0.0000 |  |
| testGap | 1.0000 | 1.0000 | 0.1700 | 0.1700 |  |
| publicSurface | 1.0000 | 1.0000 | 0.1000 | 0.1000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### file src/legacy-user.ts — medium 46 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 1.0000 | 1.0000 | 0.2800 | 0.2800 | 124c4c06e6043377e9f01b87da46a085f55b99deece1344b50015affebbb3f66 |
| fanIn | 0.0000 | 0.0000 | 0.2200 | 0.0000 |  |
| transitiveReach | 0.0000 | 0.0000 | 0.1800 | 0.0000 |  |
| testGap | 1.0000 | 1.0000 | 0.1700 | 0.1700 |  |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### file src/service.ts — medium 44 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 2.0000 | 0.2794 | 0.2200 | 0.0615 | 557c01c44fac0d4ae851238fa9f5bc5b26f777def84031c6f214fbec6b479ead, 1bc251a1d0adfc674578de18b36da2a417eae0f9f0faa4fad7f67a74adbdda02 |
| transitiveReach | 2.0000 | 0.1767 | 0.1800 | 0.0318 | 557c01c44fac0d4ae851238fa9f5bc5b26f777def84031c6f214fbec6b479ead, 1bc251a1d0adfc674578de18b36da2a417eae0f9f0faa4fad7f67a74adbdda02 |
| testGap | 0.5000 | 0.5000 | 0.1700 | 0.0850 | 1bc251a1d0adfc674578de18b36da2a417eae0f9f0faa4fad7f67a74adbdda02 |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

### symbol src/service.ts — medium 36 (risk-model/0.1, full)

| Factor | Raw | Normalized | Weight | Contribution | Evidence |
| --- | ---: | ---: | ---: | ---: | --- |
| changeSeverity | 0.9000 | 0.9000 | 0.2800 | 0.2520 | dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 |
| fanIn | 2.0000 | 0.2794 | 0.2200 | 0.0615 | 05218a50aac8b07a9fa25bd2d19a48719dde77ad10eefebe762f441847ac1302, 80f050be659f44d426e155069ca342328610511d03af949274a42c1604ae6628 |
| transitiveReach | 2.0000 | 0.1767 | 0.1800 | 0.0318 | 05218a50aac8b07a9fa25bd2d19a48719dde77ad10eefebe762f441847ac1302, 80f050be659f44d426e155069ca342328610511d03af949274a42c1604ae6628 |
| testGap | 0.0000 | 0.0000 | 0.1700 | 0.0000 | 05218a50aac8b07a9fa25bd2d19a48719dde77ad10eefebe762f441847ac1302 |
| publicSurface | 0.0000 | 0.0000 | 0.1000 | 0.0000 |  |
| historicalChurn | 1.0000 | 0.2277 | 0.0500 | 0.0114 |  |

## Recommended tests

Test inventory: 5 candidate test file(s).

- src/core.test.ts — framework jest (path:test-suffix, import:@jest/globals+call:describe, import:@jest/globals+call:it)
- src/feature.test.ts — framework unknown (path:test-suffix)
- src/service.test.ts — framework vitest (path:test-suffix, import:vitest+call:describe, import:vitest+call:it)
- src/unrelated.test.ts — framework unknown (path:test-suffix)
- tests/cochange.test.ts — framework unknown (path:test-suffix, path:test-directory)


- src/core.test.ts for src/core.ts — tier 1 file-import (confirmed 0.95)
- src/core.test.ts for src/core.ts — tier 1 file-import (confirmed 0.95)
- src/feature.test.ts for src/feature.ts — tier 2 path-convention (inferred 0.70)
- tests/cochange.test.ts for src/feature.ts — tier 4 cochange (inferred 0.40, co-changed 3x)
- src/feature.test.ts for src/feature.ts — tier 2 path-convention (inferred 0.70)
- tests/cochange.test.ts for src/feature.ts — tier 4 cochange (inferred 0.40, co-changed 3x)
- src/service.test.ts for src/service.ts — tier 1 file-import (confirmed 0.95)
- src/service.test.ts for src/service.ts — tier 1 symbol-reference (confirmed 0.95)


## Test gaps

- file src/app.ts — no-mapping (coverage: no-coverage-data)
- symbol src/app.ts — no-mapping (coverage: no-coverage-data)
- file src/core.ts — weak-mapping-only (coverage: observed-covered)
- symbol src/core.ts — weak-mapping-only (coverage: observed-covered)
- file src/feature.ts — weak-mapping-only (coverage: no-coverage-data)
- symbol src/feature.ts — weak-mapping-only (coverage: no-coverage-data)
- file src/gone-user.ts — no-mapping (coverage: no-coverage-data)
- file src/index.ts — no-mapping (coverage: no-coverage-data)
- file src/legacy-user.ts — no-mapping (coverage: no-coverage-data)
- file src/service.ts — weak-mapping-only (coverage: observed-uncovered)

## Coverage observations

- Status: valid  Format: istanbul  Artifact digest: ARTIFACT_DIGEST
- Provenance: runtime-observed (supplied artifact; aggregate counters never name an individual test).
- src/core.ts: fraction 1.0000
- src/lib/util.ts: fraction 0.5000
- src/service.ts: fraction 0.0000


## Gaps and limitations

- unstable-symbol-match (1) src/lib/util.ts: same-name-kind-only

- Static analysis does not prove runtime execution or that a recommended test exercises the affected behavior.
- Aggregate coverage cannot attribute hits to individual tests; missing coverage input is not zero coverage.
- Risk is provisional (`risk-model/0.1`) and not comparable across repositories without calibration.

## Evidence appendix

- 02cf6c89796d354ebfc61cddf7ec427a7a909a61b04a8cf38a9fba1d4bfc60bf — import-specifier src/core.ts via edge:file:src/core.ts-\>file:src/lib/util.ts:import:21 (confirmed 0.95) [21,36) specifier ./lib/util.js
- 05218a50aac8b07a9fa25bd2d19a48719dde77ad10eefebe762f441847ac1302 — call-expression src/service.test.ts via edge:file:src/service.test.ts-\>symbol:src/service.ts\#service@39:function:call:154 (confirmed 0.95) [154,161) specifier service
- 0d8465177f32e6eabb915951ceebcd11350d58d37685f6dc7dda8574feb6aac6 — import-specifier src/app.ts via edge:file:src/app.ts-\>file:src/feature.ts:import:64 (confirmed 0.95) [64,78) specifier ./feature.js
- 1bc251a1d0adfc674578de18b36da2a417eae0f9f0faa4fad7f67a74adbdda02 — import-specifier src/service.test.ts via edge:file:src/service.test.ts-\>file:src/service.ts:import:71 (confirmed 0.95) [71,85) specifier ./service.js
- 3d22e85379ecafe9b76429a2b7dc65f70d3b84a687a20f551ef8c4348ac4c916 — export-declaration src/index.ts via edge:file:src/index.ts-\>file:src/core.ts:re-export:21 (confirmed 0.95) [21,32) specifier ./core.js
- 3dc15408f8a9fe48c5872da8fad87dbd3d11d68d3a894cebd19b9880643c5be6 — import-specifier src/service.ts via edge:file:src/service.ts-\>file:src/lib/util.ts:import:21 (confirmed 0.95) [21,36) specifier ./lib/util.js
- 420718840e57b50241666de14a9133e6221a0dcf3a363f560c3441e06738201e — call-expression src/feature.test.ts via edge:symbol:src/feature.test.ts\#featureMarker@58:variable-\>symbol:src/unrelated.ts\#unrelated@0:function:call:74 (confirmed 0.95) [74,83) specifier unrelated
- 4380ec648055b94a633c5f1ada670d36d19299128c64d31d489111364e97d3f0 — call-expression src/feature.ts via edge:symbol:src/feature.ts\#feature@35:function-\>symbol:src/core.ts\#core@39:function:call:80 (confirmed 0.95) [80,84) specifier core
- 4647b754498c1b97e434952369bb2e87cf147e785475f6b32c90cdfeb5d9c388 — import-specifier src/feature.test.ts via edge:file:src/feature.test.ts-\>file:src/unrelated.ts:import:26 (confirmed 0.95) [26,42) specifier ./unrelated.js
- 527c3c4a2e4541e2a17458664e321393a63fb145b722550f2fd602606bbda707 — import-specifier src/legacy-user.ts via edge:file:src/legacy-user.ts-\>file:src/legacy.ts:import:21 (confirmed 0.95) [21,34) specifier ./legacy.js
- 557c01c44fac0d4ae851238fa9f5bc5b26f777def84031c6f214fbec6b479ead — import-specifier src/app.ts via edge:file:src/app.ts-\>file:src/service.ts:import:24 (confirmed 0.95) [24,38) specifier ./service.js
- 77ad5a3f0397b98e5bc27652fbc6548d3834191827be2b4704dbfe83a935bf95 — call-expression src/app.ts via edge:symbol:src/app.ts\#value@94:variable-\>symbol:src/feature.ts\#feature@35:function:call:114 (confirmed 0.95) [114,121) specifier feature
- 80f050be659f44d426e155069ca342328610511d03af949274a42c1604ae6628 — call-expression src/app.ts via edge:symbol:src/app.ts\#value@94:variable-\>symbol:src/service.ts\#service@39:function:call:102 (confirmed 0.95) [102,109) specifier service
- 87c26de52cba443190aecbaf5829a2f77c624bcd648a691d69ab5e88eece4d5f — call-expression src/unrelated.test.ts via edge:symbol:src/unrelated.test.ts\#unrelatedMarker@58:variable-\>symbol:src/unrelated.ts\#unrelated@0:function:call:76 (confirmed 0.95) [76,85) specifier unrelated
- 98cf85010aa507134b47ac3cf52fedfcda64b8548ec40cef10c120c3051984c8 — import-specifier src/unrelated.test.ts via edge:file:src/unrelated.test.ts-\>file:src/unrelated.ts:import:26 (confirmed 0.95) [26,42) specifier ./unrelated.js
- a4a9e7bd585c12f6991b1920ad4a9f79f1feae8ce43722ea6568cfb89b20ab3a — import-specifier src/core.test.ts via edge:file:src/core.test.ts-\>file:src/core.ts:import:53 (confirmed 0.95) [53,64) specifier ./core.js
- a5945df572ea471f9c7fd9329d95b81e31da86cc1aac0a190f36024b17e9ed87 — export-declaration src/index.ts via edge:file:src/index.ts-\>file:src/feature.ts:re-export:58 (confirmed 0.95) [58,72) specifier ./feature.js
- a8f8e26a5992f57131dcd3fd22f78fd9fe64f3ea095006317b4d7b1f3240c9b9 — call-expression src/core.ts via edge:symbol:src/core.ts\#core@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:81 (confirmed 0.95) [81,85) specifier util
- b2a5c2a740eb937d50cb67e7b0a70afdf024063540e01051431abe968f2df2d6 — import-specifier src/feature.ts via edge:file:src/feature.ts-\>file:src/core.ts:import:21 (confirmed 0.95) [21,32) specifier ./core.js
- e6735560440a5d1c87d9d8b841a5daa11ad976ba6a8c3479937b720ab2ae2127 — call-expression src/service.ts via edge:symbol:src/service.ts\#service@39:function-\>symbol:src/lib/util.ts\#util@0:function:call:84 (confirmed 0.95) [84,88) specifier util
- fdd497006bbb1eae5de689bb1790fc7e31c377413c202b4fff72fc49e52aade2 — import-specifier src/gone-user.ts via edge:file:src/gone-user.ts-\>file:src/legacy.ts:import:27 (confirmed 0.95) [27,40) specifier ./legacy.js


Referenced change evidence (severity factors):

- 124c4c06e6043377e9f01b87da46a085f55b99deece1344b50015affebbb3f66 — symbol change symbol-deleted src/legacy.ts (deleted-lines)
- dd40b773f70d515885a8e5303180db07ea48ab8651edabbc54cf66f958b95914 — symbol change signature-changed src/lib/util.ts (same-name-kind-only)

