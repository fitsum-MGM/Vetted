# ADR-015: PR Review Mode for Open-Source Repositories

Status: Accepted (not built)  
Date: 2026-12-29

## Status Notice

**Everything in this ADR is planned and not built.** No database tables, API endpoints, queue job types, worker handlers, GitHub Check Run integrations, dashboard views, or Actions import logic for PR review mode exist in the repository today. The current codebase implements only **challenge grading mode** (`Challenge`, `Candidate`, `Submission`, `GradingRun`, `Result`, `SimilarityFlag`, `SubmissionStatusRecord`, `PrComment`).

See [docs/threat-model.md](../threat-model.md) (especially Section 4 on unknown open-source PRs), [ADR-002](002-docker-sandbox-isolation.md), [ADR-003](003-bullmq-redis-job-queue.md), [ADR-005](005-external-test-suites.md), [ADR-006](006-advisory-scoring-and-human-override.md), [ADR-007](007-similarity-winnowing-before-ast.md), [ADR-008](008-prisma-and-postgresql.md), [ADR-010](010-github-intake.md), [ADR-012](012-scoring-model.md), [ADR-013](013-pr-feedback.md), and [ADR-014](014-go-test-exec-tmpfs.md) for the existing architecture and constraints.

## Context

Vetted was designed to evaluate candidate submissions to coding challenges (`packages/db/prisma/schema.prisma`): every repository maps to a `Challenge` with an external official test suite (ADR-005), every PR author is stored as a `Candidate`, submissions are compared for similarity (ADR-007), rate-limited per candidate (`SUBMISSION_LIMIT_PER_HOUR`), and scored numerically (`score_total`, `score_breakdown`, ADR-012).

Supporting general open-source pull request review changes the trust model and product semantics fundamentally:

- The repository's own test suite lives inside the repository and may be edited by the PR itself, so test output cannot be treated as tamper-proof proof.
- Contributors are open-source authors (often first-time external contributors), not hiring candidates; applying hiring vocabulary (`Candidate`), similarity flagging, or a single numeric score is inappropriate and misleading.
- Running untrusted fork PRs with their own tests and dependencies introduces higher supply-chain, abuse, and isolation risks than fixed challenge images (see `docs/threat-model.md` Section 4).
- Maintainers need a clear base-vs-head comparison grounded in repository-controlled configuration, without Vetted making merge decisions on their behalf.

## Decisions

### 1. A repository is either a challenge or a PR review project, never both

- **Decision:** A GitHub repository (`owner/repo`, compared case-insensitively) may be registered as a `Challenge` **or** as a PR review project, never both at the same time. The webhook intake router and registration checks must enforce mutual exclusivity across both modes.
- **Alternatives considered:**
  - _Allowing both modes on one repository:_ Rejected because webhooks, PR comments/checks, permissions, and contributor expectations would collide, and a misconfigured repo could accidentally run hiring similarity checks or numeric scoring on open-source PRs.
  - _A single `repositories` table with a `mode` column:_ Deferred because the configuration, retention, and relational invariants of challenges and PR review projects diverge sharply (see Decision 2).
- **Consequences:**
  - Webhook routing stays unambiguous: every registered repository dispatches to exactly one pipeline.
  - Switching a repository from one mode to the other requires an explicit migration/de-registration workflow rather than toggling a flag in place.
  - Mutual exclusivity must be enforced atomically (for example via a shared registry constraint, trigger, or transactional check) because PostgreSQL `UNIQUE` indexes cannot span two separate tables directly.

### 2. PR review has separate tables, job types, and policies

- **Decision:** PR review mode uses its own PostgreSQL tables, BullMQ queue/job types, worker handlers, and operational policies. It does **not** reuse `Challenge` or `Candidate`, does **not** run similarity/plagiarism fingerprinting (`packages/similarity`), and does **not** apply `SUBMISSION_LIMIT_PER_HOUR` per-candidate intake caps.
- **Alternatives considered:**
  - _Reusing `challenges` / `candidates` / `submissions` with nullable columns and a `type` enum:_ Rejected because `Submission` already encodes challenge-specific invariants (`candidate_id`, `UNIQUE (challenge_id, candidate_id, commit_sha)`, `Result.score_total`, `SimilarityFlag` foreign keys, and `ScoreAdjustment`). Mixing modes weakens database `CHECK` and `NOT NULL` constraints (ADR-008) and risks leaking open-source contributor PRs into hiring views, similarity comparisons, or retention queries.
  - _Sharing the `submissions` BullMQ queue with a union payload:_ Rejected because job timeouts, retry policies, worker isolation requirements, and concurrency budgets differ between challenge grading and open-source PR runs; separate job types keep blast radius and metrics isolated.
- **Consequences:**
  - Strong schema-level separation and simpler authorization/retention rules for each mode.
  - Challenge pipelines (`packages/similarity`, `SUBMISSION_LIMIT_PER_HOUR`, `ScoreAdjustment`, hiring dashboard views) remain untouched and unpolluted.
  - Requires new migrations, queue definitions, API routes, dashboard pages, and PR review rate/cost policies (concurrency limits, per-repo quotas, abuse controls).

### 3. No overall score; report test results and evidence-backed findings

- **Decision:** PR review mode does **not** compute or store an overall numeric score (`score_total`), category weights, or rankings. Output consists strictly of structured test results (base vs head status/counts/regressions) and evidence-backed findings (each anchored to verifiable evidence such as file path, line range, command/check identifier, and exit status or deterministic rule match).
- **Alternatives considered:**
  - _Reusing `scoreRun()` from `@grader/scoring` (ADR-012):_ Rejected because an arbitrary 0–100 score encourages gaming, implies false precision on heterogeneous open-source PRs, and creates friction with maintainers who want to know _what changed and broke_, not a grade.
  - _Unanchored prose summaries or speculative advice:_ Rejected because findings without concrete evidence increase reviewer noise and risk fabricating claims from attacker-controlled text.
- **Consequences:**
  - Maintainers get actionable, auditable diagnostics (what passed/failed, what changed between base and head, concrete findings).
  - PR review mode bypasses `@grader/scoring` and `score_adjustments` completely.
  - Contracts must define a strict structured finding schema (severity/category, evidence pointer, bounded size, no raw untrusted HTML or secrets).

### 4. Results from a project's own tests are "reported by the PR run", not proof

- **Decision:** Because PR review mode runs a repository's own test suite (which the PR itself may modify, skip, mock, or spoof in-process—see `T-01` and Section 4 in `docs/threat-model.md`), all UI, API, and GitHub feedback must label those outcomes explicitly as **"reported by the PR run"** (or equivalent provenance wording) rather than verified proof. Vetted must also surface whether the PR modified test files or test configuration relative to the base commit.
- **Alternatives considered:**
  - _Treating green tests from the PR run as verified correctness:_ Rejected because a PR can weaken assertions, skip failing tests, delete test files, or emit forged test runner output (especially when tests and code share one process).
  - _Blocking PRs that touch test files:_ Rejected because legitimate bug fixes and features routinely add or update tests.
- **Consequences:**
  - Honest provenance prevents maintainers from over-trusting self-reported test results.
  - Base-vs-head comparison (Decision 5) should flag test-file/config changes alongside test outcomes as review context.
  - Stronger forgery resistance remains reserved for challenge mode's external test suites (ADR-005) and isolated sidecar harnesses (`node-crud`).

### 5. Config and commands are read from the base branch; base and head are both run

- **Decision:** Review configuration and execution commands (for example, test/lint commands and project settings) are loaded strictly from the repository's **base branch** commit, never from the PR head commit. For each reviewed PR, Vetted executes **both** the base commit and the head commit under the same base-controlled configuration and compares their outcomes.
- **Alternatives considered:**
  - _Reading configuration and commands from the PR head branch:_ Rejected because an untrusted PR could rewrite commands to exfiltrate data, disable checks, alter resource limits, or print fake passing results.
  - _Running only the head commit:_ Rejected because without a base baseline, maintainers cannot tell pre-existing failures and flakiness apart from regressions introduced by the PR.
- **Consequences:**
  - PRs cannot modify the commands Vetted invokes to evaluate them.
  - Running both base and head doubles compute cost per PR (mitigated later by base-commit result caching keyed safely by trusted base SHA + config hash, never sharing writable caches across untrusted PRs).
  - PRs that legitimately need to change Vetted's config require a maintainer merge to the base branch before the new config takes effect.

### 6. First-time contributors need maintainer approval before their code runs

- **Decision:** Pull requests from first-time contributors (authors without prior approved/merged trust state on the repository) must pause in an awaiting-approval state and **never** execute PR code until a maintainer explicitly approves the run.
- **Alternatives considered:**
  - _Auto-running every public fork PR:_ Rejected because open-source repositories attract spam, abuse, resource exhaustion, and cryptomining attempts, and executing arbitrary unapproved PR code increases sandbox-escape exposure (`docs/threat-model.md` Section 4).
  - _Allowing only repository collaborators:_ Rejected because it blocks legitimate external contributions instead of giving maintainers a one-step approval gate.
- **Consequences:**
  - Reduces untrusted execution volume and enforces explicit maintainer consent before compute is spent.
  - Requires a durable approval state machine, maintainer authorization verification (GitHub permission/association or authenticated dashboard role), and an audit log entry recording who approved which `(project, pr_number, head_sha)`.
  - Approval must bind to a specific `head_sha` (or require re-approval policy decision) so a contributor cannot swap benign code for malicious code after approval.

### 7. The GitHub check is neutral by default; Vetted never approves, rejects, or merges

- **Decision:** PR review feedback posts a GitHub check/status with a **neutral** conclusion by default (never automatically blocking merges with a hard failure conclusion unless an operator explicitly configures otherwise in a later decision). Vetted **never** submits PR approval or change-request reviews, never rejects PRs, and never merges PRs.
- **Alternatives considered:**
  - _Posting `failure` on findings or test regressions:_ Rejected to preserve human maintainer authority and avoid turning noisy or self-reported findings into accidental merge blockers.
  - _Auto-approving "clean" PRs or using auto-merge:_ Rejected because Vetted cannot prove correctness of arbitrary PRs or trust PR-modified tests (Decision 4).
- **Consequences:**
  - Consistent with Vetted's advisory philosophy (ADR-006) and non-`failure` status approach (ADR-013).
  - Requires GitHub Check Runs (`checks: write`) if emitting GitHub's native `neutral` conclusion, since Commit Statuses (`statuses: write`) support only `pending`, `success`, `failure`, and `error` (ADR-013).
  - **GitHub branch-protection caveat:** A `neutral` GitHub Check Run conclusion **still satisfies a required status check** in GitHub branch protection rules. Maintainers must not mark Vetted's check as a required merge gate expecting `neutral` to block merges.
  - All GitHub output must keep template-based, validated formatting so attacker-controlled PR text, filenames, or test logs cannot inject mentions, links, HTML, or misleading instructions.

### 8. Importing results from GitHub Actions is a possible later mode

- **Decision:** Keep the PR review data model and findings/results contract open to a future **GitHub Actions import** mode, where Vetted ingests structured test/check artifacts produced by the repository's own CI workflow instead of executing the PR inside Vetted's Docker sandbox. This mode is **not** part of the initial build and does not change the security requirement to treat imported results as untrusted / "reported by the PR run".
- **Alternatives considered:**
  - _Supporting only Vetted-hosted execution forever:_ Rejected as unnecessarily rigid; repositories with complex toolchains, private runners, or heavy dependency installs may prefer running tests in GitHub Actions and sending structured results to Vetted for comparison and review presentation.
  - _Building Actions import immediately:_ Rejected to avoid widening initial scope before core PR review contracts, tables, and base/head execution are designed and hardened.
- **Consequences:**
  - Run records should include an execution-source field (e.g., sandbox vs imported) and preserve provenance so maintainers always know where results originated.
  - Importing workflow artifacts later will require strict authentication (e.g., OIDC / signed workflow identity), provenance verification (verifying event type, workflow path, and `head_sha`), strict schema/size limits, and untrusted-output sanitization.

## Planned — Not Built

The following exist today (**challenge mode only**):

- `Challenge`, `Candidate`, `Submission`, `GradingRun`, `Result`, `ScoreAdjustment`, `SimilarityFlag`, `SubmissionStatusRecord`, and `PrComment` tables (`packages/db/prisma/schema.prisma`).
- Hardened Docker sandbox CLI runner (`packages/sandbox`, ADR-011) with `--network none`, read-only rootfs/workspace, resource caps, and `allowExecTmp` only for `go-api` tests (ADR-014).
- Challenge runners: `node-crud` (sidecar harness) and `go-api` (stdlib-only, `testSuite`-mapped official tests).
- Numeric advisory scoring (`@grader/scoring`), similarity winnowing (`@grader/similarity`), and commit-status / PR-comment feedback (`@grader/feedback`, ADR-013).

The following are **planned and not built** (**PR review mode**):

- Separate PR review PostgreSQL tables and cross-table mutual-exclusivity enforcement.
- Webhook routing distinguishing challenge repos from PR review repos.
- Separate BullMQ queue, job types, worker handlers, and per-project / abuse rate limits.
- Base-branch config loader, command runner, dependency install egress proxy, and stronger runtime isolation (gVisor / Firecracker microVMs per ADR-002 / `docs/threat-model.md` Section 4).
- Base-vs-head test comparison, test-file-modification detection, and evidence-backed findings schema (no numeric score).
- First-time contributor detection and maintainer approval workflow.
- GitHub Check Runs (`neutral` conclusion) integration and PR review dashboard views.
- GitHub Actions result import mode.

## Open Questions for Contracts and Data Model Steps

1. **Mutual exclusivity enforcement:** How will PostgreSQL guarantee a repo cannot exist in both `challenges` and the PR review project table under concurrent registration—a small shared `registered_repos` table with a `UNIQUE (repo)` key and `kind` discriminator, a trigger, or a single transactional registration service? Should repo comparison normalize to lowercase at the DB constraint level (e.g., unique index on `LOWER(repo)`)?
2. **Contributor identity & approval binding:** Should PR review store contributor GitHub user ID (immutable numeric ID) alongside username, and how should "first-time contributor" be defined (`author_association` from GitHub, prior merged PR on the repo, or prior maintainer-approved run in Vetted)? Does maintainer approval apply only to the exact `head_sha`, or also subsequent pushes from the same PR/author?
3. **Who may approve runs:** Are approvals performed via the Vetted dashboard (requiring linking a reviewer/admin to repo maintainer status), via GitHub PR comments/commands (e.g., from users with `WRITE`/`MAINTAIN`/`ADMIN` permission), or via GitHub's native workflow-approval events?
4. **Base-branch config & command format:** What exact file path, schema, and versioning govern the base-branch config (for example `.vetted/review.yml` or DB-stored config synced from base branch)? Which commands/runtimes are allowed, and how are base-branch config changes reviewed and bounded (timeouts, memory, dependency allowlists)?
5. **Base-commit execution & caching:** When running both base and head, how do we pin `base_sha` (PR `base.sha` at webhook time vs current tip of base branch) and handle force-pushes or superseded commits? Can base results be cached safely by `(project_id, base_sha, config_hash)` without sharing writable caches with untrusted PR runs?
6. **Findings & test-result contract:** What is the exact Zod schema for evidence-backed findings (allowed categories, severities, file/line pointers, evidence snippet limits, redaction of secrets/control characters, and caps on finding count per run)? How do we represent flaky/nondeterministic test differences between base and head, and how do we report test-file or config edits in the PR diff?
7. **GitHub feedback surface:** Adopting `neutral` requires GitHub Check Runs (`checks: write`) in addition to or instead of Commit Statuses (`statuses: write`). Will PR review mode also post/update a single summary PR comment, and what exact template rules guarantee safe output (no raw logs, mentions, HTML, or links from untrusted PRs)?
8. **Dependency installation & sandbox boundary:** Which isolation tier is mandatory before enabling PR review execution against public forks (gVisor `runsc`, Firecracker microVMs, or ephemeral single-use VMs), and what registry egress-proxy / lifecycle-script policy applies during dependency install?
9. **Rate limits, quotas, and retention:** What limits replace `SUBMISSION_LIMIT_PER_HOUR` (per-project concurrent runs, per-PR debouncing/cancel-in-progress on `synchronize`, per-author pending approval cap, daily compute budget)? What retention period and PII rules apply to open-source contributor records, diffs, and logs compared to the 90-day challenge retention?
10. **Future Actions import boundary:** What fields belong on the initial PR review run table now (such as `source: 'sandbox' | 'github_actions'`, `external_run_id`, `provenance`) so a later Actions import mode fits cleanly without breaking existing contracts?
11. **Dashboard access model:** Can PR review projects share the existing `users` table with per-project maintainer scoping, or do they need separate org/project membership and roles?
