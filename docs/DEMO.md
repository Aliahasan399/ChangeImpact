# Practical demonstration — `@changeimpact/cli@1.0.0`

An independent, deterministic walkthrough using only the published npm CLI.
It does not use a ChangeImpact development build, workspace links, or files
from the ChangeImpact repository.

The demo builds a two-commit JavaScript sample with two source files and one
JSON file, then runs `scan`, `changes`, and `analyze`. Expected counts below
were observed from the published `1.0.0` CLI on 2026-12-31 (see
[release verification](RELEASE_VERIFICATION_V1.0.0.md)).

## 1. Requirements

| Requirement | Notes |
| --- | --- |
| Node.js 24+ | `engines.node >= 24`; CI uses Node 24 |
| npm 11+ | Installs `@changeimpact/cli@1.0.0` and its nine dependency packages |
| Git 2.50+ (Linux) / 2.55+ (Windows) | Required for `changes` and `analyze` (ADR-030 ABI gate). macOS Git analysis is unsupported in v1.0.0; `scan` works on all three OSes. |
| Network access | Only for the initial npm install. All analysis commands below use `--no-network`. |

Check versions:

```bash
node --version
npm --version
git --version
```

Exit codes used by the CLI: `0` success, `1` risk gate met (`--fail-on`), `2`
usage/repository error, `3` analysis or hard-limit failure.

## 2. Install the published CLI

Global install (bash or PowerShell):

```sh
npm install --global @changeimpact/cli@1.0.0
```

Or install locally in an empty project without a global package:

```bash
mkdir changeimpact-demo && cd changeimpact-demo
npm init -y
npm install @changeimpact/cli@1.0.0
# bash:      ./node_modules/.bin/changeimpact ...
# PowerShell: .\node_modules\.bin\changeimpact.cmd ...
```

The examples below assume `changeimpact` is on `PATH` (global install).

## 3. Check the CLI version

```sh
changeimpact --version
# 1.0.0

changeimpact --help
# Commands: scan, init, changes, analyze, ai, explain, server, help
```

## 4. Initialize the sample repository

Create a new directory **outside** the ChangeImpact repository. This demo uses
CLI defaults (no `changeimpact.config.json`) so that `data/config.json` is the
single unsupported-file gap. (`changeimpact init` is available if you want a
starter config, but adding another `.json` config file would add a second gap.)

**bash**

```bash
mkdir changeimpact-sample && cd changeimpact-sample
git init -b main
git config core.autocrlf false

mkdir -p src data

cat > src/a.js <<'EOF'
export function compute(value) {
  return value + 1;
}
EOF

cat > src/b.js <<'EOF'
import { compute } from "./a.js";

export function run(value) {
  const once = compute(value);
  return compute(once);
}
EOF

cat > data/config.json <<'EOF'
{"mode":"demo"}
EOF

git add .
git -c user.name=Demo -c user.email=demo@example.invalid commit -m "Base: compute and run"
```

**Windows PowerShell**

```powershell
mkdir changeimpact-sample
cd changeimpact-sample
git init -b main
git config core.autocrlf false

New-Item -ItemType Directory -Path src,data -Force | Out-Null

@'
export function compute(value) {
  return value + 1;
}
'@ | Set-Content -Path src\a.js -Encoding utf8

@'
import { compute } from "./a.js";

export function run(value) {
  const once = compute(value);
  return compute(once);
}
'@ | Set-Content -Path src\b.js -Encoding utf8

@'
{"mode":"demo"}
'@ | Set-Content -Path data\config.json -Encoding utf8

git add .
git -c user.name=Demo -c user.email=demo@example.invalid commit -m "Base: compute and run"
```

## 5. Scan JavaScript files

```sh
changeimpact scan . --format json --out scan.json --no-network
```

Expected `scan` summary in `scan.json` (schema `graph-summary@1.0`, byte-identical on repeated runs):

| Field | Value |
| --- | --- |
| `fileCount` | 2 (`src/a.js`, `src/b.js`) |
| `symbolCount` | 2 (`compute`, `run`) |
| `edgeCount` | 3 (1 `import` edge, 2 `call` edges from `run` to `compute`) |
| `unresolvedImports` | 0 |
| `gapCount` | 1 (`{"code":"unsupported-file","count":1,"detail":"Unsupported file extension .json."}`) |

The `.json` file is accepted by the scanner and reported as an explicit
`unsupported-file` gap; it is not imported, so there are no unresolved
imports. Edges are `confirmed` with confidence `0.95` and include source
spans, deterministic IDs, and content hashes.

## 6. Compare two Git revisions

Modify one line in `src/a.js`: `return value + 1;` → `return value + 2;`, then
commit the change.

**bash**

```bash
cat > src/a.js <<'EOF'
export function compute(value) {
  return value + 2;
}
EOF

git add src/a.js
git -c user.name=Demo -c user.email=demo@example.invalid commit -m "Change compute increment"
BASE=$(git rev-parse HEAD~1)
changeimpact changes . --base "$BASE" --head HEAD --format json --out changes.json --no-network
```

**Windows PowerShell**

```powershell
@'
export function compute(value) {
  return value + 2;
}
'@ | Set-Content -Path src\a.js -Encoding utf8

git add src\a.js
git -c user.name=Demo -c user.email=demo@example.invalid commit -m "Change compute increment"
$BASE = git rev-parse HEAD~1
changeimpact changes . --base $BASE --head HEAD --format json --out changes.json --no-network
```

> **Git reference syntax:** pass explicit 40-hex commit OIDs (as above), plain
> branch/tag names, or `HEAD`. Arguments such as `HEAD~1` are intentionally
> rejected by the CLI's Git reference validator.

Expected `scan` summary in `changes.json` (schema `change-report@1.0`):

| Field | Value |
| --- | --- |
| `fileChangeCount` | 1 (`src/a.js`, `kind: "modified"`) |
| `hunkCount` | 1 |
| `symbolChangeCount` | 1 (`compute`, `kind: "body-changed"`, `confidenceBasis: "signature-hash"`, `certainty: "confirmed"`) |
| `gapCount` | 0 |

## 7. Run impact analysis

```bash
changeimpact analyze . --base "$BASE" --head HEAD --format json --out impact.json --no-network
# PowerShell: changeimpact analyze . --base $BASE --head HEAD --format json --out impact.json --no-network
```

Also available: a Markdown report (`--format md --out impact.md`) and a CI risk
gate (`--fail-on medium`, which exits 1 for this sample because two findings
are assessed as `medium`).

Expected `scan` summary in `impact.json` (schema `impact-report@1.1`):

| Field | Value |
| --- | --- |
| `findingCount` | 2 — direct `file` `src/b.js` (via import edge) and direct `symbol` `run` (via call edge) |
| `riskAssessmentCount` | 2 — both `band: "medium"`, `score: 32`, `risk-model/0.1`, mode `full` |
| `evidenceCount` | 2 impact edge evidence rows (import-specifier + call-expression); with the changed-symbol evidence ID referenced by `changeSeverity`, three distinct evidence identifiers appear across the analysis |
| `partial` | `false` (`gaps: []`) |
| `coverage.status` | `"not-provided"` (no `--coverage` artifact supplied) |
| `testGapCount` | 2 (`reason: "no-mapping"`), `recommendationCount` 0 |

## 8. Findings, confidence, evidence, and risk

Each finding in `impact.json` contains:

- `classification` (`direct`, depth 1 here) and `targetType` / `targetPath`.
- `certainty: "confirmed"` and `confidence: 0.95`, derived from the confirmed
  static import/call edge — not a claim that the code will execute at runtime.
- `seedId` (the changed file or symbol) and `evidencePath` / `evidenceRefs`
  pointing into the top-level `evidence` array, where each row carries
  `kind`, `filePath`, `edgeId`, `spanStart`/`spanEnd`, `specifier`, and
  `confidence`.

Each `riskAssessments` entry refers to `findingId` and exposes the `band`,
numeric `score`, `modelVersion`, `mode`, and `factors` with `weight`,
`normalized`, `contribution`, and `evidenceIds`:

- `changeSeverity` (weight `0.28`, contribution `0.14`, referencing the changed
  symbol) and `testGap` (weight `0.17`, contribution `0.17`) are the contributing
  factors in this sample.
- `fanIn`, `transitiveReach`, and `publicSurface` contribute `0`.
- `historicalChurn` contributes `0.0114` from the two-commit history.

Risk scores are provisional explainability aids (`risk-model/0.1`), not failure
probabilities or security severities. To gate CI on the assessed band:

```sh
changeimpact analyze . --base "$BASE" --head HEAD --fail-on medium --no-network
echo "exit=$?"   # 1 for this sample (two medium findings)
```

## 9. Unsupported-file gaps and missing test coverage

- **Unsupported JSON gap:** `data/config.json` produces one
  `unsupported-file` gap in `scan.json` (`Unsupported file extension .json.`).
  The scan still succeeds; gaps are explicit evidence that the analyzer did
  not interpret that file, not a silent omission.
- **Test-coverage gaps:** the sample has no test files and no coverage artifact
  was passed with `--coverage`, so `impact.json` reports
  `coverage.status: "not-provided"` and two `testGaps` with
  `reason: "no-mapping"`. The `testGap` risk factor is therefore normalized to
  `1`, which is why both findings are assessed `medium` rather than lower.
- If you add tests and an Istanbul/V8 coverage JSON file, rerun with
  `changeimpact analyze . --base "$BASE" --head HEAD --coverage <coverage.json> --no-network`
  to replace missing-coverage gaps with actual mapping evidence.

This small sample is a deterministic interface demonstration, not exhaustive
production testing. For full release evidence, see
[docs/RELEASE_VERIFICATION_V1.0.0.md](RELEASE_VERIFICATION_V1.0.0.md),
[docs/CLEAN_INSTALL.md](CLEAN_INSTALL.md), and [docs/PACKAGING.md](PACKAGING.md).
