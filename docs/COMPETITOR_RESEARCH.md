# Competitor Research — ChangeImpact

Status: Phase 0  
Research date: 2026-12-02  
Method: official product/documentation pages, public repositories, and search results. No paid plans were purchased and no private benchmarks were run.

## 1. Research questions

1. Which products already answer "what does this change affect?"
2. At what granularity (project, file, symbol, API contract)?
3. What is deterministic vs AI-generated?
4. Where are the gaps ChangeImpact can credibly occupy?
5. What market signals exist (active products, abandoned products, acquisition)?

Claims below are limited to what sources state. "Not documented" means the source set did not establish it — not that the capability is absent.

## 2. Executive summary

- **No single product combines** symbol-level JS/TS impact analysis, explicit evidence/confidence, test recommendations, explainable risk, and local-first privacy.
- **CodeScene** owns behavioral code health and change coupling at organization scale; it is complementary but not a per-change symbol blast-radius tool.
- **Nx** has the strongest deterministic affected-task selection in monorepos, but it operates at project/task granularity and requires an Nx workspace.
- **Graphite** optimizes PR stacking and merge throughput; it is workflow infrastructure, not dependency analysis.
- **GitHub CodeQL** is deep semantic security analysis, not change impact; it shares the "code as data" philosophy but answers a different question.
- **Mapnostics** is the closest active positioning: plain-English blast radius traced from a dependency graph, with risk ranking and PR summaries. Its claims require independent verification.
- **Blast Radius (blast-radius.dev)** targeted cross-service API/schema impact but is explicitly inactive. This is a demand warning: "impact analysis" alone is not a durable business; the wedge must be sharp and local-first.
- **Deska** and similar AI-first tools are emerging; they describe agent-estimated blast radius. This validates interest but raises the bar for evidence and trust.

## 3. Profiles

### 3.1 CodeScene

**Primary purpose:** Behavioral code analysis and technical-debt prioritization.

**Documented capabilities:**

- Code Health metric aggregated from 25+ code-level factors, scored 1–10, with green/yellow/red classification.
- Hotspots combining change frequency and complexity; change coupling (modules that change together over time), including cross-team coupling.
- Architectural analyses (hotspots/change coupling at architecture level).
- Pull-request integration, IDE extensions, CLI, and a Code Health MCP server.
- 30+ languages.

**Technical approach (public):** Behavioral analysis of version-control history combined with static code metrics; the company publishes research (Code Red) linking Code Health to delivery outcomes.

**Strengths:**

- Organizational prioritization, not just file-level warnings.
- Historical/behavioral dimension (change coupling) that pure static graphs miss.
- Mature integrations and research-backed marketing.

**Limitations relative to ChangeImpact:**

- The documented core is code health/hotspots, not per-change symbol-level blast radius with evidence paths.
- Change coupling is a historical correlation, not a static dependency proof; the two are different signals.
- No public claim of symbol-level test recommendation for a specific diff.
- Commercial SaaS/enterprise orientation; local-first/self-hosted code analysis is not the documented default.

**Overlap:** code health, hotspots, PR comments, architecture views.

**Sources:** https://codescene.com/product/code-health, https://codescene.io/docs/guides/technical/change-coupling.html, https://codescene.com/product/behavioral-code-analysis

### 3.2 Nx

**Primary purpose:** Monorepo build system and task orchestration.

**Documented capabilities:**

- Project graph and task graph; `nx affected` selects tasks whose declared inputs a change touches.
- `--explain` reports why tasks are affected; `nx graph --affected` visualizes projects.
- Remote caching, distributed task execution, generators, module boundary rules.
- Nx 24 moved from project-based to task-based affected selection (Nx 23 and earlier remain via `affected.legacy`).

**Technical approach (public):** Git diff → changed files → task input matching → dependent task output/input propagation.

**Strengths:**

- Deterministic, explainable task selection with a real graph.
- Strong monorepo support and CI cost reduction.
- Transparent semantics for inputs/outputs.

**Limitations relative to ChangeImpact:**

- Granularity is project/task, not symbol; a change to one function selects whole tasks unless inputs are finely configured.
- Requires an Nx workspace and correct `inputs`/`outputs` configuration; misconfiguration silently changes results.
- Not designed to report downstream API consumers, evidence paths, or test-level recommendations for arbitrary repositories.
- JS/TS-centric ecosystem.

**Overlap:** dependency graph, affected selection, explainability.

**Sources:** https://nx.dev/docs/features/ci-features/affected

### 3.3 Graphite

**Primary purpose:** PR stacking, review workflow, merge queue, CI optimization.

**Documented capabilities:**

- Stacked PRs and stack-aware merge queue with rebase/squash/fast-forward strategies.
- Merge queue validates stacks in parallel and keeps trunk green.
- AI reviews, PR inbox, CLI, GitHub App.
- CI optimizations for stacked workflows.

**Technical approach (public):** Git branch stacking plus a merge queue service integrated with GitHub; AI review layer.

**Strengths:**

- Deep workflow integration and developer adoption in stacked-PR teams.
- Stack-aware merge queue is a real differentiator.
- Complements impact analysis: it decides *how* changes land, not *what* they affect.

**Limitations relative to ChangeImpact:**

- No documented static dependency/blast-radius analysis.
- Value depends on adopting a specific PR workflow.
- Merge-queue correctness is about semantic conflicts, not downstream consumers.

**Overlap:** PR-centric surface, AI review adjacency. Mostly complementary.

**Sources:** https://www.graphite.com/docs/graphite-merge-queue, https://www.graphite.com/docs/stacking-and-ci

### 3.4 GitHub CodeQL

**Primary purpose:** Semantic code analysis for security vulnerabilities, surfaced as code-scanning alerts.

**Documented capabilities:**

- CodeQL database created by extracting a relational representation (AST, data-flow, control-flow graphs).
- QL queries, including data-flow/control-flow path results.
- Supported languages: C/C++, C#, Go, Java/Kotlin, JavaScript/TypeScript, Python, Ruby, Rust, Swift, GitHub Actions workflows.
- Default/advanced setup, CLI, VS Code, query packs, multi-repo variant analysis.

**Technical approach (public):** Compile-time extraction for compiled languages, source extraction for interpreted languages; queries over a relational database.

**Strengths:**

- Deep semantic modeling and variant analysis at scale.
- First-class GitHub integration and query ecosystem.
- Rigorous evidence (paths, locations) for security findings.

**Limitations relative to ChangeImpact:**

- Optimized for vulnerability classes, not "what depends on this changed symbol?"
- Query authoring is specialist work; results are security alerts, not impact/test/risk reports.
- Compiled-language analysis requires a build; build integration is heavy.
- No test recommendation or change-risk scoring.

**Overlap:** static semantic graph, evidence paths, GitHub PR surface, JS/TS support.

**Sources:** https://codeql.github.com/docs/codeql-overview/about-codeql/, https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning-with-codeql

### 3.5 Mapnostics

**Primary purpose:** AI codebase intelligence with an Impact Simulator.

**Documented capabilities (public site):**

- Plain-English change simulation ("what breaks if I remove the auth middleware?").
- Traces dependents through an import/call graph and ranks them High/Medium/Low with reasoning.
- Surfaces API routes, pages, database reads/writes, untested files, undeclared env vars.
- Copyable PR summary; MCP server; GitHub integration; dead/zombie code, code map, health score, bus-factor views.

**Strengths:**

- Closest product positioning to ChangeImpact.
- UX that translates graph facts into reviewer language.
- Multi-surface (GitHub, MCP) and explicit "traced from your graph" claim.

**Limitations / open questions:**

- Public marketing claims could not be independently verified in this research; accuracy on large monorepos is unknown.
- AI-first framing raises the evidence/verification bar; the site does not publish a confidence taxonomy or deterministic report schema.
- Local-first/self-hosted availability is not clearly documented on the reviewed pages.
- Pricing/free tier exist but were not evaluated.

**Overlap:** blast radius, risk ranking, test coverage signals, PR summaries. This is the primary competitor to differentiate against.

**Sources:** https://www.mapnostics.com/features/impact-simulator

### 3.6 Blast Radius (blast-radius.dev)

**Primary purpose:** Cross-repository API/schema/contract change impact for services.

**Documented capabilities (public site):**

- Parses PR diffs, detects API/schema modifications, maps affected services, posts a PR comment.
- GitHub/GitLab, self-hosted, read-only repository access.

**Market signal:** The site states the project is **no longer active** after validation showed the problem "exists" but was "not a priority for teams right now." This is a direct warning about willingness to pay and adoption friction.

**Implication for ChangeImpact:** Do not compete on generic "cross-service impact" as the wedge. Start with a sharp, local, JS/TS developer workflow (pre-commit/CI) where value is immediate and setup is zero-infrastructure.

**Sources:** https://blast-radius.dev/

### 3.7 Adjacent tools (brief)

| Tool | Role | Relationship |
| --- | --- | --- |
| SonarQube | Code quality/security rules, quality gates | Adjacent; no per-change symbol blast radius documented |
| Sourcegraph | Code search and code intelligence | Adjacent; search/navigation, not change-risk reports |
| Semgrep | Pattern-based SAST | Adjacent; security patterns, not dependency impact |
| Deska (blog) | AI agent estimating blast radius | Emerging alternative narrative; evidence depth unknown |
| Knip | Unused files/exports/dependencies | Complementary signal for dead code, not impact traversal |
| dependency-cruiser | Dependency rules and graph | Complementary/validation, not a product surface |

## 4. Capability comparison

Legend: ● documented, ◐ partial/adjacent, ○ not documented in reviewed sources, ? unverified.

| Capability | ChangeImpact (planned) | CodeScene | Nx | Graphite | CodeQL | Mapnostics |
| --- | --- | --- | --- | --- | --- | --- |
| JS/TS import graph | ● symbol-level | ◐ language-level | ● project/task | ○ | ● semantic | ● claimed |
| Symbol-level reverse impact | ● | ○ | ○ | ○ | ◐ query-dependent | ● claimed |
| Direct vs transitive classification | ● | ◐ coupling/hotspots | ◐ task graph | ○ | ◐ query path | ◐ claimed |
| Evidence path per finding | ● | ◐ hotspot factors | ● affected graph | ○ | ● data-flow paths | ◐ claimed |
| Confidence taxonomy | ● | ○ | ○ | ○ | ◐ query precision | ○ |
| Test recommendations | ● | ◐ coverage views | ◐ affected tests | ○ | ○ | ◐ coverage signal |
| Explainable risk score | ● | ● Code Health | ○ | ○ | ◐ severity | ◐ High/Med/Low |
| Local-first, no network | ● | ○ | ● (local CLI) | ○ | ◐ CLI/self-host | ? |
| Zero-infra CLI | ● | ◐ CLI exists | ● (requires Nx) | ◐ CLI + service | ◐ CLI + DB | ? |
| AI explanation (optional) | ● | ● | ◐ | ● | ○ | ● |
| AI cannot create findings | ● by design | ? | n/a | n/a | n/a | ? |
| PR comment | ● later | ● | ◐ | ● | ● alerts | ● |
| Monorepo packages | ● | ● | ● | ◐ | ● | ● |
| Framework route/API awareness | ◐ later | ◐ | ◐ | ○ | ◐ | ● claimed |

## 5. Established vs differentiated

### Established (table stakes; do not claim as innovation)

- Import/dependency graph visualization.
- Project-level affected selection (Nx).
- Code health/hotspot metrics (CodeScene).
- Security scanning and data-flow findings (CodeQL).
- PR comments and CI integration (Graphite/CodeQL/CodeScene).
- AI summaries of diffs.

### Credible differentiators to investigate

1. **Evidence-first symbol blast radius** for JS/TS with a strict confirmed/probable/inferred/unknown taxonomy and min-confidence path semantics.
2. **Local-first with zero infrastructure**: one command, no DB/queue/account; network disabled by default.
3. **Explainable risk** whose arithmetic is visible and reproducible, with no LLM in the scoring path.
4. **Test recommendations with tiers**, including explicit "untested affected" gaps.
5. **Deterministic report contract** (versioned JSON) suitable for CI gates and audits.
6. **AI as a bounded explainer**: receives only evidence, cannot add findings, consent-gated.

### Differentiators that are weaker than they look

- "Blast radius" as a label: already used by multiple products; not defensible alone.
- "AI-powered impact": easy to claim, hard to prove; Mapnostics/Deska already occupy the narrative.
- Cross-service/cross-repo contracts: Blast Radius tried it and stopped; high integration cost, unclear willingness to pay.
- Language breadth: CodeScene/CodeQL already cover 10–30+ languages; a broad claim would be unsubstantiated.

## 6. Market signals and implications

1. **Demand exists but is not urgent for every team.** Blast Radius's shutdown is evidence that "nice to have" cross-service impact does not sell itself. The MVP must target a painful, frequent moment: the pre-push/PR check in JS/TS repos.
2. **Monorepo pain is real and monetizable.** Nx's affected workflow and Graphite's adoption show teams pay for CI time and merge throughput. ChangeImpact should integrate with, not replace, these tools.
3. **Trust is the bottleneck for AI-first analysis.** CodeQL's evidence paths and CodeScene's research-backed metrics show that credibility comes from explainability. ChangeImpact should make evidence the product, not a debug view.
4. **Privacy is a wedge.** Local-first analysis with no upload is a clear contrast to SaaS code-intelligence platforms, especially for enterprises.
5. **Complement, don't boil the ocean.** The first release should not attempt security scanning, code health scoring, or merge queues. It should do one thing: deterministic impact for a change set.

## 7. Research limitations

- No hands-on trials, no accuracy benchmarks, no pricing analysis.
- Public docs change; versions and claims are dated 2026-12-02.
- "Not documented" does not prove absence.
- Mapnostics/Deska claims are vendor statements, not independently verified.
- CodeScene research is vendor-published; it was not replicated.

## 8. Sources

- CodeScene Code Health: https://codescene.com/product/code-health
- CodeScene change coupling: https://codescene.io/docs/guides/technical/change-coupling.html
- CodeScene behavioral analysis: https://codescene.com/product/behavioral-code-analysis
- Nx affected: https://nx.dev/docs/features/ci-features/affected
- Graphite merge queue: https://www.graphite.com/docs/graphite-merge-queue
- Graphite CI optimizations: https://www.graphite.com/docs/stacking-and-ci
- CodeQL overview: https://codeql.github.com/docs/codeql-overview/about-codeql/
- GitHub code scanning with CodeQL: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning-with-codeql
- Mapnostics Impact Simulator: https://www.mapnostics.com/features/impact-simulator
- Blast Radius (inactive): https://blast-radius.dev/
