# Data Model — ChangeImpact

Status: Phase 0 design  
Target: PostgreSQL 17+ via Prisma ORM 7.10 in server mode; no database in local CLI mode

## 1. Modeling principles

1. **Immutable snapshots.** A snapshot describes a repository at a commit + dirty state. It is never edited.
2. **Runs reference snapshots.** An analysis run never mutates its inputs.
3. **Evidence is normalized, not embedded prose.** Findings link to evidence records by ID.
4. **Deterministic IDs for analysis artifacts.** Database surrogate keys are separate from domain IDs.
5. **Source code is not stored.** Store paths, hashes, spans, and redacted snippets only when explicitly enabled.
6. **JSONB is used for model-versioned payloads** (factor breakdowns, hunk data), not for core relational structure.

## 2. Entity relationship diagram

```mermaid
erDiagram
    WORKSPACE ||--o{ REPOSITORY : owns
    REPOSITORY ||--o{ SNAPSHOT : has
    SNAPSHOT ||--o{ FILE_VERSION : contains
    FILE_VERSION ||--o{ SYMBOL : declares
    SNAPSHOT ||--o{ DEPENDENCY_EDGE : contains
    SNAPSHOT ||--o{ TEST_CASE : contains
    SNAPSHOT ||--o{ CHANGE_SET : base_of
    SNAPSHOT ||--o{ CHANGE_SET : head_of
    CHANGE_SET ||--o{ CHANGE : contains
    SNAPSHOT ||--o{ ANALYSIS_RUN : analyzed_by
    CHANGE_SET ||--o{ ANALYSIS_RUN : input_to
    ANALYSIS_RUN ||--o{ IMPACT_FINDING : produces
    ANALYSIS_RUN ||--o{ EVIDENCE : collects
    ANALYSIS_RUN ||--o{ ANALYSIS_GAP : reports
    IMPACT_FINDING ||--o{ FINDING_EVIDENCE : cites
    EVIDENCE ||--o{ FINDING_EVIDENCE : cited_by
    IMPACT_FINDING ||--o| RISK_ASSESSMENT : scored_by
    IMPACT_FINDING ||--o{ TEST_RECOMMENDATION : recommends
    TEST_CASE ||--o{ TEST_RECOMMENDATION : recommended
    ANALYSIS_RUN ||--o{ REPORT : renders
    ANALYSIS_RUN ||--o{ AI_EXPLANATION : explains
    REPOSITORY ||--o{ CONSENT_RECORD : consents
    REPOSITORY ||--o{ ANALYSIS_CONFIG : configures
```

## 3. Core entities

### 3.1 Workspace (server mode, later)

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| name | text | unique per deployment |
| createdAt | timestamptz | |
| settings | jsonb | feature flags, AI policy |

A workspace is the tenant boundary. Local CLI has no workspace.

### 3.2 Repository

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| workspaceId | uuid FK | nullable in local mode |
| provider | enum | `local`, `github` |
| owner / name | text | GitHub coordinates when applicable |
| localPath | text | canonical path; never exposed in reports |
| defaultBranch | text | |
| createdAt / updatedAt | timestamptz | |
| archivedAt | timestamptz? | soft delete |

Constraints: `(workspaceId, provider, owner, name)` unique; local path unique per workspace.

### 3.3 Snapshot

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| repositoryId | uuid FK | |
| commitSha | text | 40/64 hex |
| baseSha | text? | for comparison snapshots |
| dirty | boolean | working tree included |
| analyzerVersion | text | engine + adapter versions |
| contentDigest | text | sha256 of sorted file hashes |
| fileCount / symbolCount / edgeCount | int | denormalized counters |
| status | enum | `building`, `ready`, `failed` |
| createdAt | timestamptz | |

Invariant: `(repositoryId, contentDigest, analyzerVersion)` unique — the same tree analyzed by the same engine reuses the snapshot.

### 3.4 FileVersion

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| snapshotId | uuid FK | |
| path | text | POSIX relative |
| language | enum | `ts`, `tsx`, `js`, `jsx`, `json`, `other` |
| contentHash | text | sha256 |
| loc | int | lines of code |
| isTest | boolean | |
| packageName | text? | workspace package |
| parseStatus | enum | `ok`, `partial`, `skipped` |

Constraints: `(snapshotId, path)` unique.

### 3.5 Symbol

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| fileVersionId | uuid FK | |
| domainId | text | deterministic `symbol:...` identifier |
| name | text | |
| qualifiedName | text | |
| kind | enum | function, class, interface, type, enum, variable, method, property, namespace |
| exported / defaultExport | boolean | |
| startLine / startCol / endLine / endCol | int | 1-based |
| startOffset / endOffset | int | UTF-16 offsets |
| signatureHash | text | normalized |
| bodyHash | text | normalized |

Constraints: `(fileVersionId, domainId)` unique; index `(fileVersionId, startOffset)`.

### 3.6 DependencyEdge

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| snapshotId | uuid FK | |
| fromType / toType | enum | `file`, `symbol`, `package`, `external` |
| fromId / toId | text | domain IDs |
| kind | enum | import, re-export, type-import, dynamic-import, require, symbol-reference, call, type-reference, package-dep |
| certainty | enum | confirmed, probable, inferred, unknown |
| confidence | numeric(3,2) | 0.00–1.00 |
| resolved | boolean | compiler/resolver result |
| specifier | text? | original literal |
| spanStart / spanEnd | int? | UTF-16 offsets of the referencing syntax |
| provenanceHash | text | hash of kind + specifier + span + analyzer version |

Edges do **not** hold a foreign key to `Evidence`. Edges are snapshot-scoped; evidence is run-scoped (a run materializes edge provenance into `Evidence` rows when a finding cites it). This avoids a scope cycle between immutable snapshots and run-specific evidence.

Constraints: index `(snapshotId, toId, fromId)` and `(snapshotId, fromId)` for forward/reverse traversal.

### 3.7 TestCase

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| snapshotId | uuid FK | |
| fileVersionId | uuid FK | |
| framework | enum | vitest, jest, mocha, node-test, playwright, unknown |
| name | text? | suite/test name when statically extractable |
| startLine | int? | |

### 3.8 ChangeSet

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| repositoryId | uuid FK | |
| baseSnapshotId | uuid FK | |
| headSnapshotId | uuid FK | |
| baseRef / headRef | text | as requested |
| strategy | enum | `commit`, `working-tree`, `range` |
| createdAt | timestamptz | |

Invariant: base and head snapshots belong to the same repository; a `working-tree` head may be dirty.

### 3.9 Change

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| changeSetId | uuid FK | |
| filePath | text | new path |
| oldPath | text? | renames |
| changeType | enum | added, deleted, modified, renamed |
| oldContentHash / newContentHash | text? | |
| hunks | jsonb | `[{oldStart,oldLines,newStart,newLines}]` |
| symbolChangeKind | enum? | added, deleted, signature, export, body, comment-only, file-level |
| oldSymbolDomainId / newSymbolDomainId | text? | |

### 3.10 AnalysisRun

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| repositoryId | uuid FK | |
| changeSetId | uuid FK | |
| snapshotId | uuid FK | head snapshot |
| status | enum | queued, running, complete, complete-with-gaps, failed, cancelled |
| stage | text? | current stage |
| progress | int | 0–100 |
| engineVersion | text | |
| configHash | text | |
| startedAt / finishedAt | timestamptz? | |
| errorCode / errorMessage | text? | no source content |
| summary | jsonb | counts by severity/type/gaps |

### 3.11 ImpactFinding

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| targetType | enum | file, symbol, package |
| targetDomainId | text | |
| targetPath | text | denormalized |
| classification | enum | direct, transitive, public-surface, test-only, unknown |
| depth | int | 0 for changed nodes, ≥1 dependents |
| confidence | numeric(3,2) | min edge confidence on path |
| certainty | enum | confirmed, probable, inferred, unknown |
| riskAssessmentId | uuid FK? | |
| evidencePath | jsonb | ordered edge/evidence IDs, bounded |
| createdAt | timestamptz | |

Constraints: `(runId, targetDomainId, classification)` unique; index `(runId, riskAssessmentId)`, `(runId, classification)`.

### 3.12 Evidence

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| kind | enum | import-specifier, export-declaration, symbol-reference, type-reference, call-expression, git-hunk, test-import, coverage-line, package-dependency, historical-cochange |
| filePath | text | POSIX |
| startLine / startCol / endLine / endCol | int | |
| snippetHash | text | hash of the snippet, not the snippet |
| snippetRedacted | text? | only if snippets enabled |
| source | enum | analyzer, git, coverage, history |
| analyzerVersion | text | |
| certainty | enum | |
| payload | jsonb? | kind-specific (e.g., specifier) |

Constraints: index `(runId, kind)`. Evidence rows are immutable.

### 3.13 FindingEvidence

Join table for ordered citation paths:

| Field | Type | Notes |
| --- | --- | --- |
| findingId | uuid FK | |
| evidenceId | uuid FK | |
| position | int | path order |
| role | enum | seed, hop, test, risk-factor |

PK `(findingId, evidenceId, position)`.

### 3.14 RiskAssessment

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| score | int | 0–100 |
| band | enum | low, medium, high, critical |
| modelVersion | text | |
| factors | jsonb | array of `{id, rawValue, normalized, weight, contribution, evidenceIds}` |
| reduced | boolean | true when optional factors missing |

### 3.15 TestRecommendation

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| findingId | uuid FK | |
| testCaseId | uuid FK | |
| tier | int | 1–4 |
| reason | enum | static-import, convention, coverage, historical |
| confidence | numeric(3,2) | |
| evidenceId | uuid FK | |

### 3.16 AnalysisGap

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| code | enum/text | see ANALYSIS_ENGINE §12 |
| filePath | text? | |
| detail | text | bounded, no source content |
| count | int | aggregated occurrences |

### 3.17 Report

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| format | enum | json, md, html |
| schemaVersion | text | e.g. `1.0` |
| contentHash | text | |
| storageKey | text? | file/object location |
| createdAt | timestamptz | |

### 3.18 AiExplanation

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| runId | uuid FK | |
| findingId | uuid FK | |
| provider | text | |
| model | text | |
| promptHash | text | never store raw prompt by default |
| output | text | validated, evidence-cited |
| consentRecordId | uuid FK | required |
| createdAt | timestamptz | |

AI explanations are excluded from deterministic report hashes.

**Phase 5 CLI realization (ADR-032):** the local-first artifact is
`ai-explanation@1.0` (findingId, status `ai-generated|deterministic-fallback`,
provider/model/promptVersion, summary/mechanism/riskRationale, caveats,
claims with evidence citations, derived citations) — no UUIDs/timestamps,
stored as a separate JSON file, never merged into an `impact-report`.

### 3.19 ConsentRecord

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| repositoryId | uuid FK | |
| policyVersion | text | provider/data-policy version shown to the user |
| provider | text | endpoint host/provider identifier |
| grantedAt | timestamptz | |
| revokedAt | timestamptz? | |
| grantedBy | text | user/principal identifier |
| scope | jsonb | allowed payload categories and snippet cap |

Invariant: no `AiExplanation` may exist without an active consent record at call time; revocation blocks future calls but does not delete historical explanations (they remain audit data until retention expiry).

### 3.20 AnalysisConfig

| Field | Type | Notes |
| --- | --- | --- |
| id | uuid PK | |
| repositoryId | uuid FK | |
| version | int | |
| config | jsonb | validated by Zod schema |
| createdBy | text? | |
| createdAt | timestamptz | |

Config includes ignore globs, caps, risk weights, `failOn`, AI policy, include/exclude paths. Changes create a new version; runs store `configHash`.

## 4. Relationship semantics

- `Snapshot → FileVersion → Symbol` is a containment hierarchy at one point in time.
- `DependencyEdge` is **within** a snapshot. It never crosses snapshots; impact across versions is computed from the head snapshot plus the diff.
- `Change` is an input description; `ImpactFinding` is an output interpretation. Do not conflate them.
- `Evidence` is scoped to a run because spans and hashes are run-specific.

## 5. Invariants

1. A run's `snapshotId` equals its change set's `headSnapshotId`.
2. Every finding has ≥1 `FindingEvidence` row.
3. Every risk assessment belongs to exactly one finding and has ≥1 factor with evidence.
4. `confidence` is within `[0,1]`; `score` within `[0,100]`.
5. Deleted files never appear as head `FileVersion`; they appear only in `Change`.
6. Reports are reproducible from `(snapshot, changeSet, config, engineVersion)`.
7. No absolute paths or raw source in persisted fields unless snippets are explicitly enabled.
8. `AnalysisGap` rows are never deleted after a run completes.

## 6. Indexes and performance

Minimum indexes:

- `snapshot(repositoryId, commitSha)`
- `file_version(snapshotId, path)`
- `symbol(fileVersionId, startOffset)`
- `dependency_edge(snapshotId, toId)` — reverse traversal
- `dependency_edge(snapshotId, fromId)` — forward traversal
- `impact_finding(runId, classification, confidence)`
- `impact_finding(runId, riskAssessmentId)`
- `evidence(runId, kind)`
- `test_recommendation(findingId)`

Large JSONB payloads (hunks, evidence paths) are bounded at write time (e.g., ≤ 100 hunks/file, ≤ 64 path hops).

## 7. Retention and deletion

- Default retention: snapshots 30 days, runs 90 days, reports 90 days (server mode).
- Deleting a repository cascades to snapshots, runs, findings, evidence, reports, and AI explanations.
- Local CLI writes report files only; the optional cache is content-addressed and safe to delete at any time.
- Evidence snippets are purged before reports when retention expires; findings without evidence are not retained.

## 8. Local cache (CLI, no database)

```
.changeimpact/
├─ cache/
│  ├─ files/<sha256>.json        parsed file facts (imports/symbols)
│  └─ snapshots/<snapshotId>.json graph artifact
├─ reports/<runId>.json
└─ reports/<runId>.md
```

Cache keys include analyzer version and compiler options hash. Corrupt entries are ignored and rebuilt; the cache is never authoritative.

## 9. Report schema (external contract)

Top-level fields (schema `1.0`):

```json
{
  "schemaVersion": "1.0",
  "run": { "id", "engineVersion", "createdAt", "status", "base", "head" },
  "summary": { "filesChanged", "symbolsChanged", "findings", "bySeverity", "gaps" },
  "changes": [...],
  "findings": [...],
  "tests": [...],
  "gaps": [...],
  "evidence": [...],
  "ai": null
}
```

Rules:

- Findings are sorted by `(risk.score desc, findingId)`.
- Evidence is deduplicated and referenced by ID.
- `ai` is `null` in deterministic mode; when present it is marked `nonDeterministic`.
- Unknown/new fields are rejected by strict validators, not ignored.

## Phase 6 addendum — server store layout (ADR-033)

Transitional file-backed store (`@changeimpact/server-store`) under the
server data dir. All writes are atomic (temp + rename/link) under a
heartbeat lock with stale-steal; corrupt files fail closed.

- **Workspace meta + tokens**: token secrets stored only as SHA-256 hashes;
  read-through mtime/size cache; `wx`-init via temp + hard-link publish.
- **Repositories**: API record UUID + `gitRepositoryId` (hex64 config digest)
  + sanitized display name; canonical-path dedupe within the workspace. No
  filesystem paths in API representations.
- **Runs**: record binding the report pair (`change` + `impact` texts),
  idempotency request-hash + key-hash, status machine
  `queued → running → completed|failed` (+ queued-only `cancelled`),
  summary counts, retained SSE log (≤500 events / 256 KiB) with persisted
  `nextEventSeq`. Restart recovery marks `queued|running` as
  `failed/interrupted` unless a completed report pair is adopted.
- **Cursors**: HMAC-signed, bound to run + filter hash; canonical base64url.
- **AI consent**: `@changeimpact/ai` consent store at `<data-dir>/ai/`
  (server-dir store, never a repo working tree), keyed by `gitRepositoryId`,
  bound to the server-env provider identity.
