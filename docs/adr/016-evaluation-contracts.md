# ADR-016: PR Review Evaluation Contracts

Status: Accepted (not built)  
Date: 2026-12-29

## Status Notice

**Everything in this ADR is planned and not built.** No schemas, parsers, database tables, queue jobs, worker handlers, or UI views implementing these contracts exist in the repository today. The existing challenge-mode report format (`HarnessReport` / `GRADER_REPORT_V1` in `packages/runners/src/report.ts`) is **unchanged** by this ADR.

See [ADR-015](015-pr-review-mode.md) for the PR review mode architectural decisions, [ADR-013](013-pr-feedback.md) for existing privacy-safe PR feedback rules, and [docs/threat-model.md](../threat-model.md) for the untrusted-input and forgery threat model.

## Context

Under [ADR-015](015-pr-review-mode.md), PR review mode must:

- Run both the base commit and the head commit under base-branch configuration.
- Report test results and evidence-backed findings with **no overall numeric score**.
- Label project-run test results as `"reported by the PR run"`, not proof.
- Support both Vetted sandbox execution and a possible later GitHub Actions import mode.
- Treat every value emitted by a PR run as untrusted data.

Challenge mode's `HarnessReport` (`packages/runners/src/report.ts`) is tailored to single-commit external test harnesses (`port`, `serverReady`, `readyMs`, `requirement`, `level`, max 200 tests, no findings or base-vs-head comparison). Reusing it for arbitrary open-source PRs would force awkward fields or weaken its strict validation. This ADR defines a separate versioned contract for PR review mode.

## 1. Record Definitions (`schemaVersion: 1`)

All objects are strict (`additionalProperties: false` / Zod `.strict()`). Unknown fields must fail validation.

All **text length limits** in this ADR are defined in **UTF-8 bytes after `JSON.stringify` escaping**, excluding the surrounding quote characters:

```text
escapedJsonBytes(s) = Buffer.byteLength(JSON.stringify(s), 'utf8') - 2
```

This accounts for multi-byte UTF-8 characters and JSON escapes (`\n`, `\"`, `\\`, `\u00xx`) directly inside every cap with no hidden expansion multiplier.

To keep evaluation summaries compact while supporting up to `2,000` tests per attempt (and up to `4,000` distinct tests across `base` + `head`), **test lists and comparison lists are stored separately from the evaluation summary** and bounded independently (see Section 3 for the exact byte arithmetic).

### 1.1 `EvaluationSummary`

Top-level summary record for one PR review evaluation of `(projectId, prNumber, baseSha, headSha)`. Stored without inline `tests[]` or `comparisons[]`.

| Field                       | Type                               | Req | Allowed Values / Format                                                      | Notes                                                                                       |
| --------------------------- | ---------------------------------- | --- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `schemaVersion`             | `integer`                          | Yes | `1`                                                                          | Contract version for PR review evaluations.                                                 |
| `id`                        | `string`                           | Yes | UUID v4                                                                      | Unique evaluation identifier.                                                               |
| `projectId`                 | `string`                           | Yes | UUID v4                                                                      | References the PR review project (not `challenges.id`).                                     |
| `prNumber`                  | `integer`                          | Yes | `1..1_000_000_000`                                                           | GitHub pull request number.                                                                 |
| `baseSha`                   | `string`                           | Yes | `^[0-9a-f]{40}$`                                                             | Pinned base commit SHA.                                                                     |
| `headSha`                   | `string`                           | Yes | `^[0-9a-f]{40}$`                                                             | Pinned PR head commit SHA.                                                                  |
| `source`                    | `enum`                             | Yes | `'sandbox' \| 'github_actions'`                                              | Execution origin (`github_actions` reserved for future mode).                               |
| `externalRunId`             | `string \| null`                   | No  | `^[A-Za-z0-9._-]{1,128}$` or `null`                                          | Optional workflow run ID for future `github_actions` imports.                               |
| `provenance`                | `enum`                             | Yes | `'reported_by_pr_run'`                                                       | Always marks PR-executed results as unverified.                                             |
| `configSource`              | `ConfigSource`                     | Yes | `{ ref: 'base', sha, path, sha256 }`                                         | Proves config/commands came from the base branch.                                           |
| `status`                    | `enum`                             | Yes | `'completed' \| 'incomplete' \| 'infrastructure_error'`                      | Derived deterministically (see Section 2.4).                                                |
| `incompleteReason`          | `enum \| null`                     | No  | See Section 3.1                                                              | Required when `status === 'incomplete'`; `null` otherwise.                                  |
| `unconfirmedChange`         | `boolean`                          | Yes | `true \| false`                                                              | `true` if a required confirmation retry could not run within the 2-attempt cap.             |
| `testFilesChanged`          | `boolean`                          | Yes | `true \| false`                                                              | Whether the PR diff touched test files or test configs.                                     |
| `changedTestFiles`          | `string[]`                         | Yes | `0..100` sorted safe repo-relative paths (`<= 256` escaped JSON bytes each)  | Shortened if more than `100`; does **not** make evaluation `incomplete`.                    |
| `changedTestFilesTotal`     | `integer`                          | Yes | `>= changedTestFiles.length`                                                 | True count of changed test files before shortening.                                         |
| `changedTestFilesTruncated` | `boolean`                          | Yes | `changedTestFilesTotal > changedTestFiles.length`                            | Explicit flag when `changedTestFiles` is shortened.                                         |
| `baseAttempts`              | `AttemptSummary[]`                 | Yes | `0..2` items (`0` only if aborted before launch on `infrastructure_error`)   | Summaries for `baseSha` attempts (tests stored separately).                                 |
| `headAttempts`              | `AttemptSummary[]`                 | Yes | `0..2` items (`0` only if aborted before launch on `infrastructure_error`)   | Summaries for `headSha` attempts (tests stored separately).                                 |
| `comparisonsRef`            | `ArtifactRef \| null`              | Yes | Reference to stored `ComparisonList` (or `null` if no tests were compared)   | Stored apart from `EvaluationSummary`; capped at `4 MiB`.                                   |
| `comparisonsCount`          | `integer`                          | Yes | `0..4000`                                                                    | Number of distinct tests in `ComparisonList`.                                               |
| `findings`                  | `Finding[]`                        | Yes | `0..200` items (aggregated one per `ruleId` for `test.*` and `diff.*` rules) | Evidence-backed findings (no overall score).                                                |
| `findingsLimitExceeded`     | `boolean`                          | Yes | `true \| false`                                                              | If `true`, `status` must not be `'completed'` (`'incomplete'` or `'infrastructure_error'`). |
| `summaryCounts`             | `Record<ComparisonClass, integer>` | Yes | Non-negative ints for all 9 classes                                          | Must sum to `comparisonsCount` and match `ComparisonList`.                                  |
| `totalDurationMs`           | `integer`                          | Yes | `0..1_500_000`                                                               | End-to-end wall-clock duration (`25` min max; see Section 3.1).                             |
| `createdAt`                 | `string`                           | Yes | ISO-8601 UTC (`Z`)                                                           | Evaluation creation timestamp.                                                              |
| `completedAt`               | `string \| null`                   | No  | ISO-8601 UTC (`Z`) or `null`                                                 | Completion timestamp.                                                                       |

`ConfigSource`:

| Field    | Type     | Req | Allowed Values / Format                               |
| -------- | -------- | --- | ----------------------------------------------------- |
| `ref`    | `enum`   | Yes | `'base'`                                              |
| `sha`    | `string` | Yes | `^[0-9a-f]{40}$`                                      |
| `path`   | `string` | Yes | Safe repo-relative path (`<= 256` escaped JSON bytes) |
| `sha256` | `string` | Yes | `^[0-9a-f]{64}$`                                      |

`ArtifactRef`:

| Field    | Type      | Req | Allowed Values / Format                                      |
| -------- | --------- | --- | ------------------------------------------------------------ |
| `kind`   | `enum`    | Yes | `'attempt_tests' \| 'comparison_list' \| 'attempt_log_tail'` |
| `id`     | `string`  | Yes | UUID v4                                                      |
| `sha256` | `string`  | Yes | `^[0-9a-f]{64}$`                                             |
| `bytes`  | `integer` | Yes | UTF-8 byte length within artifact cap                        |

### 1.2 `AttemptSummary` and `AttemptTests`

One execution of a single target (`base` or `head`) for one base-config command. The summary lives inside `EvaluationSummary`; the test list lives in a separate `AttemptTests` record referenced by `testsRef`. Findings live solely on `EvaluationSummary` (there is no per-attempt findings list).

`AttemptSummary`:

| Field                 | Type                  | Req | Allowed Values / Format                                                                                                                           | Notes                                                                                                                                         |
| --------------------- | --------------------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | `string`              | Yes | UUID v4                                                                                                                                           | Unique attempt identifier.                                                                                                                    |
| `target`              | `enum`                | Yes | `'base' \| 'head'`                                                                                                                                | Which commit was executed.                                                                                                                    |
| `commitSha`           | `string`              | Yes | `^[0-9a-f]{40}$`                                                                                                                                  | Must match `baseSha` or `headSha`.                                                                                                            |
| `attemptNumber`       | `integer`             | Yes | `1 \| 2`                                                                                                                                          | Attempt index for this target (max 2 total, including `infra_error` retries).                                                                 |
| `commandId`           | `string`              | Yes | `^[a-z0-9._-]{1,64}$`                                                                                                                             | Logical ID from base config, never a raw shell command.                                                                                       |
| `runner`              | `enum`                | Yes | `'node-test' \| 'go-test' \| 'custom'`                                                                                                            | Test output parser used.                                                                                                                      |
| `status`              | `enum`                | Yes | `'completed' \| 'install_failed' \| 'build_failed' \| 'unexplained_exit_failure' \| 'incomplete' \| 'timed_out' \| 'oom_killed' \| 'infra_error'` | See definitions below (partial-failure rule applies even when other tests failed).                                                            |
| `ignoredForReduction` | `boolean`             | Yes | `true \| false`                                                                                                                                   | `true` only for an `'infra_error'` attempt superseded by a `'completed'` retry.                                                               |
| `exitCode`            | `integer \| null`     | Yes | `-1..255` or `null`                                                                                                                               | Process exit code, or `null` if killed/not started.                                                                                           |
| `durationMs`          | `integer`             | Yes | `0..300_000`                                                                                                                                      | Wall-clock duration for this attempt.                                                                                                         |
| `outputBytes`         | `integer`             | Yes | `0..16_777_216`                                                                                                                                   | Combined stdout + stderr bytes read via streaming parser (`16 MiB` planned max).                                                              |
| `outputTruncated`     | `boolean`             | Yes | `true \| false`                                                                                                                                   | If `true`, `status` must not be `'completed'` (keeps any higher-priority failure status such as `'oom_killed'`).                              |
| `testsLimitExceeded`  | `boolean`             | Yes | `true \| false`                                                                                                                                   | If `true`, `status` must not be `'completed'` (keeps any higher-priority failure status such as `'build_failed'`).                            |
| `duplicateTestIds`    | `boolean`             | Yes | `true \| false`                                                                                                                                   | `true` if any `testId` repeated; affects **only** those tests, not the whole attempt.                                                         |
| `duplicateTestCount`  | `integer`             | Yes | `>= 0`                                                                                                                                            | Number of distinct `testId`s that appeared more than once in this attempt.                                                                    |
| `testsCount`          | `integer`             | Yes | `0..2000`                                                                                                                                         | Number of `TestResult` records stored in `testsRef`.                                                                                          |
| `testsRef`            | `ArtifactRef \| null` | Yes | Reference to stored `AttemptTests` (or `null` when none stored)                                                                                   | Separate artifact; capped at `5 MiB`.                                                                                                         |
| `logTailRef`          | `ArtifactRef \| null` | Yes | Reference to stored redacted log tail (`kind: 'attempt_log_tail'`, or `null` when none stored)                                                    | Separate artifact; capped at `64 KiB`. Dashboard-only, **never** posted to GitHub; deleted with the evaluation. **Redaction is best effort.** |
| `incompleteReason`    | `enum \| null`        | No  | See Section 3.1                                                                                                                                   | Required when `status === 'incomplete'`; `null` otherwise.                                                                                    |
| `startedAt`           | `string`              | Yes | ISO-8601 UTC (`Z`)                                                                                                                                | Attempt start timestamp.                                                                                                                      |
| `finishedAt`          | `string`              | Yes | ISO-8601 UTC (`Z`)                                                                                                                                | Attempt finish timestamp.                                                                                                                     |

**Attempt failure status definitions (checked in priority order):**

1. `'infra_error'`: Sandbox or worker infrastructure failed before or outside valid test execution (missing image, Docker daemon error, failed checkout). If retried cleanly on the same side to `'completed'` (with no recorded failed tests in the `infra_error` attempt), the `infra_error` attempt sets `ignoredForReduction: true` and is excluded from state reduction.
2. `'oom_killed'`: Attempt container was killed by cgroup OOM (`State.OOMKilled === true`).
3. `'timed_out'`: Attempt hit its `300s` wall-clock timeout and was killed.
4. `'install_failed'`: Dependency installation exited non-zero (even if cached/partial output existed).
5. `'build_failed'`: **Any** package or test file failed to compile, build, or load (including a test file or package load failure such as a `SyntaxError` or missing import) — **even if other packages or test files ran and reported normal test failures**. A test file or package load failure marks the attempt `'build_failed'` and is **not** recorded as a `TestResult` (even if a test runner such as `node --test` emits a file-level failure line for it).
6. `'unexplained_exit_failure'`: The test run aborted or exited non-zero with no reported `failed` or `error` test explaining that exit (for example, crash in teardown, `os.Exit(1)`, uncaught exception outside a test case, or suppressed runner output).
7. `'incomplete'`: Parsing failed or a structural limit was exceeded (`tests_limit_exceeded`, `output_limit_exceeded`, `payload_limit_exceeded`, `invalid_report`, `total_timeout`).
8. `'completed'`: Install, build, load, and test execution all finished cleanly within limits, and either exit code was `0` or every non-zero exit is explained by reported `failed`/`error` tests.

`AttemptTests` (separate artifact, max `5 MiB`):

| Field           | Type           | Req | Allowed Values / Format |
| --------------- | -------------- | --- | ----------------------- |
| `schemaVersion` | `integer`      | Yes | `1`                     |
| `attemptId`     | `string`       | Yes | UUID v4                 |
| `tests`         | `TestResult[]` | Yes | `0..2000` items         |

### 1.3 `TestResult`

One test observed inside an `AttemptTests` record.

| Field              | Type                      | Req | Allowed Values / Format                                                       | Notes                                                                                                   |
| ------------------ | ------------------------- | --- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `id`               | `string`                  | Yes | `^[a-z0-9-]{1,64}$`                                                           | Canonical ID hashed from the **full, unshortened** `(suite, name)` (Section 2.1).                       |
| `suite`            | `string`                  | Yes | `<= 200` escaped JSON bytes (normalized POSIX path or Go package path)        | Shortened on code-point boundary if longer; sets `suiteTruncated: true`.                                |
| `suiteTruncated`   | `boolean`                 | Yes | `true \| false`                                                               | Explicit flag when `suite` display text was shortened.                                                  |
| `name`             | `string`                  | Yes | `<= 256` escaped JSON bytes (NFC, sanitized)                                  | Shortened on code-point boundary if longer; sets `nameTruncated: true`. Never shown verbatim on GitHub. |
| `nameTruncated`    | `boolean`                 | Yes | `true \| false`                                                               | Explicit flag when `name` display text was shortened.                                                   |
| `status`           | `enum`                    | Yes | `'passed' \| 'failed' \| 'error' \| 'skipped' \| 'timeout' \| 'incomplete'`   | `'error'` is normalized to `'failed'`. `'timeout'` stays `'inconclusive'`.                              |
| `durationMs`       | `integer`                 | Yes | `0..300_000`                                                                  | Negative or invalid duration marks the test `'incomplete'`.                                             |
| `failureCode`      | `enum \| null`            | No  | `'assertion' \| 'runtime_error' \| 'compile_error' \| 'timeout' \| 'unknown'` | Fixed allowlisted failure category.                                                                     |
| `summary`          | `string \| null`          | No  | `<= 512` escaped JSON bytes (sanitized)                                       | Dashboard-only diagnostic excerpt; shortened with `summaryTruncated: true`. Never posted to GitHub.     |
| `summaryTruncated` | `boolean`                 | Yes | `true \| false`                                                               | Explicit flag when `summary` was shortened.                                                             |
| `evidence`         | `EvidencePointer \| null` | No  | See `EvidencePointer` below                                                   | Optional file/line pointer for the test or failure.                                                     |
| `provenance`       | `enum`                    | Yes | `'reported_by_pr_run'`                                                        | Always explicit on every test record.                                                                   |

### 1.4 `Finding` and `EvidencePointer`

Every finding must carry `1..5` verifiable `EvidencePointer` items. No numeric score field exists.

**Aggregation rule:** All `test.*` findings and `diff.tests_modified` are **aggregated to at most one `Finding` per `ruleId` per evaluation**. `totalCount` records the exact number of affected tests or files, `evidence` contains up to `5` representative items (sorted deterministically by `testId` / `path`), and `evidenceTruncated` is `totalCount > evidence.length`. Even `2,000` failing tests produce **1** `test.new_failure` finding, preventing overflow of the `200`-finding cap.

`Finding`:

| Field               | Type                | Req | Allowed Values / Format                                                                                               | Notes                                                                  |
| ------------------- | ------------------- | --- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `id`                | `string`            | Yes | `^[a-z0-9-]{1,64}$`                                                                                                   | `f-<sha256_12>` over `(category, ruleId)` for aggregated rules.        |
| `category`          | `enum`              | Yes | `'test_regression' \| 'test_modified' \| 'config_issue' \| 'static_analysis' \| 'hygiene' \| 'security' \| 'runtime'` | High-level grouping.                                                   |
| `severity`          | `enum`              | Yes | `'info' \| 'low' \| 'medium' \| 'high' \| 'critical'`                                                                 | Severity of the individual finding (not an overall score).             |
| `ruleId`            | `string`            | Yes | `^[a-z0-9._-]{1,64}$`                                                                                                 | Stable rule ID (see required rules below).                             |
| `title`             | `string`            | Yes | `<= 120` escaped JSON bytes (sanitized)                                                                               | Shortened on code-point boundary with `titleTruncated: true`.          |
| `titleTruncated`    | `boolean`           | Yes | `true \| false`                                                                                                       | Explicit flag when `title` was shortened.                              |
| `message`           | `string`            | Yes | `<= 1,024` escaped JSON bytes (sanitized)                                                                             | Dashboard-only explanation; shortened with `messageTruncated: true`.   |
| `messageTruncated`  | `boolean`           | Yes | `true \| false`                                                                                                       | Explicit flag when `message` was shortened.                            |
| `totalCount`        | `integer`           | Yes | `>= 1`                                                                                                                | True count of affected tests/files/events represented by this finding. |
| `evidenceTruncated` | `boolean`           | Yes | `totalCount > evidence.length`                                                                                        | `true` when more than `5` items matched this rule.                     |
| `provenance`        | `enum`              | Yes | `'base_config' \| 'reported_by_pr_run' \| 'diff_analysis' \| 'system'`                                                | Origin of the evidence.                                                |
| `evidence`          | `EvidencePointer[]` | Yes | `1..5` items                                                                                                          | Sorted deterministically; must be non-empty.                           |

**Required contract findings:**

| `ruleId`                      | `category`        | `severity` | Aggregated?  | When Emitted                                                                                                                                                              |
| ----------------------------- | ----------------- | ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.head_install_failed`     | `runtime`         | `high`     | No           | `head` ends in `install_failed` (regardless of `base` status).                                                                                                            |
| `run.head_build_failed`       | `runtime`         | `high`     | No           | `head` ends in `build_failed` (regardless of `base` status).                                                                                                              |
| `run.head_unexplained_exit`   | `runtime`         | `high`     | No           | `head` ends in `unexplained_exit_failure` (regardless of `base` status).                                                                                                  |
| `run.head_timed_out`          | `runtime`         | `high`     | No           | `head` ends in `timed_out` (regardless of `base` status).                                                                                                                 |
| `run.head_oom_killed`         | `runtime`         | `high`     | No           | `head` ends in `oom_killed` (regardless of `base` status).                                                                                                                |
| `run.base_install_failed`     | `runtime`         | `medium`   | No           | `base` ends in `install_failed`.                                                                                                                                          |
| `run.base_build_failed`       | `runtime`         | `medium`   | No           | `base` ends in `build_failed`.                                                                                                                                            |
| `run.base_unexplained_exit`   | `runtime`         | `medium`   | No           | `base` ends in `unexplained_exit_failure`.                                                                                                                                |
| `run.base_timed_out`          | `runtime`         | `medium`   | No           | `base` ends in `timed_out`.                                                                                                                                               |
| `run.base_oom_killed`         | `runtime`         | `medium`   | No           | `base` ends in `oom_killed`.                                                                                                                                              |
| `test.new_failure`            | `test_regression` | `high`     | Yes (1/eval) | Any test classifies as `new_failure` (head failure observed in any attempt with `baseState` passed, skipped, or absent, except clean 2-attempt `flaky`).                  |
| `test.head_failed`            | `test_regression` | `high`     | Yes (1/eval) | Any `head` failure was observed (`headSawFailure === true`) and the comparison class is **not** `new_failure` or `already_failing` (includes `flaky` and `inconclusive`). |
| `test.passed_then_skipped`    | `test_regression` | `medium`   | Yes (1/eval) | `baseState === 'passed'` and `headState === 'skipped'` (classified `inconclusive`).                                                                                       |
| `test.failed_then_skipped`    | `test_regression` | `medium`   | Yes (1/eval) | `baseState === 'failed'` and `headState === 'skipped'` (classified `inconclusive`).                                                                                       |
| `test.head_timeout`           | `runtime`         | `medium`   | Yes (1/eval) | `headState === 'timeout'` (classified `inconclusive`).                                                                                                                    |
| `test.fixed_in_modified_file` | `test_modified`   | `medium`   | Yes (1/eval) | `class === 'fixed'` and `testFileChanged === 'yes'` (a "fix" may be a weakened or rewritten assertion).                                                                   |
| `test.removed`                | `test_modified`   | `medium`   | Yes (1/eval) | `class === 'removed'` (present on `base`, absent on completed `head`).                                                                                                    |
| `diff.tests_modified`         | `test_modified`   | `info`     | Yes (1/eval) | PR diff modifies one or more test files or test configs relative to `baseSha`.                                                                                            |

**Non-OOM infrastructure faults:** Non-OOM infrastructure faults (such as a missing image, Docker daemon error, or failed checkout) produce **no** finding. Only OOM termination emits `run.head_oom_killed` / `run.base_oom_killed`.

`EvidencePointer`:

| Field              | Type              | Req | Allowed Values / Format                                     | Notes                                                         |
| ------------------ | ----------------- | --- | ----------------------------------------------------------- | ------------------------------------------------------------- |
| `kind`             | `enum`            | Yes | `'file_line' \| 'command_exit' \| 'test_id' \| 'diff_path'` | Discriminator for which fields are meaningful.                |
| `sha`              | `string`          | Yes | `^[0-9a-f]{40}$`                                            | Must match `baseSha` or `headSha`.                            |
| `path`             | `string \| null`  | No  | Safe repo-relative POSIX path (`<= 256` escaped JSON bytes) | Required for `file_line` / `diff_path`; sets `pathTruncated`. |
| `pathTruncated`    | `boolean`         | Yes | `true \| false`                                             | Explicit flag when `path` display text was shortened.         |
| `startLine`        | `integer \| null` | No  | `>= 1`                                                      | Optional start line (`file_line`).                            |
| `endLine`          | `integer \| null` | No  | `>= startLine`                                              | Optional end line (`file_line`).                              |
| `commandId`        | `string \| null`  | No  | `^[a-z0-9._-]{1,64}$`                                       | Required for `command_exit`.                                  |
| `exitCode`         | `integer \| null` | No  | `-1..255`                                                   | Process exit code (`command_exit`).                           |
| `testId`           | `string \| null`  | No  | `^[a-z0-9-]{1,64}$`                                         | Required for `test_id`.                                       |
| `excerpt`          | `string \| null`  | No  | `<= 512` escaped JSON bytes (sanitized, redacted)           | Dashboard-only snippet; sets `excerptTruncated`.              |
| `excerptTruncated` | `boolean`         | Yes | `true \| false`                                             | Explicit flag when `excerpt` was shortened.                   |

### 1.5 `ComparisonList` and `TestComparison`

Stored separately from `EvaluationSummary` (capped at `4 MiB`, max `4,000` distinct tests across the union of `base` and `head`).

`ComparisonList`:

| Field           | Type               | Req | Allowed Values / Format    |
| --------------- | ------------------ | --- | -------------------------- |
| `schemaVersion` | `integer`          | Yes | `1`                        |
| `evaluationId`  | `string`           | Yes | UUID v4                    |
| `comparisons`   | `TestComparison[]` | Yes | `0..4000` unique `testId`s |

`TestComparison`:

| Field             | Type      | Req | Allowed Values / Format                                                                                                  | Notes                                                                                                               |
| ----------------- | --------- | --- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `testId`          | `string`  | Yes | `^[a-z0-9-]{1,64}$`                                                                                                      | Canonical ID hashed from full `(suite, name)`.                                                                      |
| `suite`           | `string`  | Yes | Normalized suite from head (or base if `removed`), `<= 200` escaped JSON bytes                                           |                                                                                                                     |
| `suiteTruncated`  | `boolean` | Yes | `true \| false`                                                                                                          | Explicit truncation flag.                                                                                           |
| `name`            | `string`  | Yes | Sanitized name from head (or base if `removed`), `<= 256` escaped JSON bytes                                             |                                                                                                                     |
| `nameTruncated`   | `boolean` | Yes | `true \| false`                                                                                                          | Explicit truncation flag.                                                                                           |
| `baseState`       | `enum`    | Yes | `'passed' \| 'failed' \| 'skipped' \| 'timeout' \| 'flaky' \| 'run_failed' \| 'incomplete' \| 'infra_error' \| 'absent'` | Reduced state on `base` (`error` normalized to `failed`; see Section 2.2).                                          |
| `headState`       | `enum`    | Yes | Same enum as `baseState`.                                                                                                | Reduced state on `head`.                                                                                            |
| `class`           | `enum`    | Yes | See Section 2.5 (exactly one of the 9 classes).                                                                          |                                                                                                                     |
| `testFileChanged` | `enum`    | Yes | `'yes' \| 'no' \| 'unknown'`                                                                                             | `'no'` whenever `testFilesChanged === false`. `'unknown'` **only** when `testFilesChanged === true` and unmappable. |
| `provenance`      | `enum`    | Yes | `'reported_by_pr_run'`                                                                                                   |                                                                                                                     |

### 1.6 Examples (Same Format for Node and Go)

All test IDs and aggregated finding IDs below are real SHA-256 outputs computed using the formulas in Sections 1.4 and 2.1:

- `test/person.test.js\0create person > rejects missing name` -> `create-person-rejects-missing-name-2eff81fc726f`
- `example.com/tasksapi\0TestCreateTask/invalid_age` -> `testcreatetask-invalid-age-dd8405cd95f7`
- `test_regression\0test.new_failure` -> `f-cd211354672b`
- `test_modified\0diff.tests_modified` -> `f-aa25fa7048c8`

#### Node.js Example (`EvaluationSummary` + referenced `AttemptTests` + `ComparisonList`)

`EvaluationSummary`:

```json
{
  "schemaVersion": 1,
  "id": "11111111-1111-4111-8111-111111111111",
  "projectId": "22222222-2222-4222-8222-222222222222",
  "prNumber": 42,
  "baseSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "headSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "source": "sandbox",
  "externalRunId": null,
  "provenance": "reported_by_pr_run",
  "configSource": {
    "ref": "base",
    "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "path": ".vetted/review.yml",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  },
  "status": "completed",
  "incompleteReason": null,
  "unconfirmedChange": false,
  "testFilesChanged": true,
  "changedTestFiles": ["test/person.test.js"],
  "changedTestFilesTotal": 1,
  "changedTestFilesTruncated": false,
  "baseAttempts": [
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "target": "base",
      "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "attemptNumber": 1,
      "commandId": "unit-tests",
      "runner": "node-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 0,
      "durationMs": 4200,
      "outputBytes": 1280,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "aaaaaaaa-1111-4111-8111-111111111111",
        "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
        "bytes": 620
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:00:00Z",
      "finishedAt": "2026-12-29T10:00:04Z"
    },
    {
      "id": "33333333-3333-4333-8333-333333333334",
      "target": "base",
      "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "attemptNumber": 2,
      "commandId": "unit-tests",
      "runner": "node-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 0,
      "durationMs": 4110,
      "outputBytes": 1280,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "aaaaaaaa-1111-4111-8111-111111111112",
        "sha256": "2222222222222222222222222222222222222222222222222222222222222222",
        "bytes": 620
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:00:10Z",
      "finishedAt": "2026-12-29T10:00:14Z"
    }
  ],
  "headAttempts": [
    {
      "id": "44444444-4444-4444-8444-444444444444",
      "target": "head",
      "commitSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "attemptNumber": 1,
      "commandId": "unit-tests",
      "runner": "node-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 1,
      "durationMs": 4510,
      "outputBytes": 1940,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "bbbbbbbb-1111-4111-8111-111111111111",
        "sha256": "3333333333333333333333333333333333333333333333333333333333333333",
        "bytes": 685
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:00:05Z",
      "finishedAt": "2026-12-29T10:00:10Z"
    },
    {
      "id": "44444444-4444-4444-8444-444444444445",
      "target": "head",
      "commitSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "attemptNumber": 2,
      "commandId": "unit-tests",
      "runner": "node-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 1,
      "durationMs": 4480,
      "outputBytes": 1940,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "bbbbbbbb-1111-4111-8111-111111111112",
        "sha256": "4444444444444444444444444444444444444444444444444444444444444444",
        "bytes": 685
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:00:15Z",
      "finishedAt": "2026-12-29T10:00:19Z"
    }
  ],
  "comparisonsRef": {
    "kind": "comparison_list",
    "id": "cccccccc-1111-4111-8111-111111111111",
    "sha256": "5555555555555555555555555555555555555555555555555555555555555555",
    "bytes": 380
  },
  "comparisonsCount": 1,
  "findings": [
    {
      "id": "f-cd211354672b",
      "category": "test_regression",
      "severity": "high",
      "ruleId": "test.new_failure",
      "title": "Tests transitioned to failing on head",
      "titleTruncated": false,
      "message": "Reported by the PR run: 1 test failed on head after passing on base across 2 attempts per side.",
      "messageTruncated": false,
      "totalCount": 1,
      "evidenceTruncated": false,
      "provenance": "reported_by_pr_run",
      "evidence": [
        {
          "kind": "test_id",
          "sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "path": "test/person.test.js",
          "pathTruncated": false,
          "startLine": 18,
          "endLine": 28,
          "commandId": "unit-tests",
          "exitCode": 1,
          "testId": "create-person-rejects-missing-name-2eff81fc726f",
          "excerpt": "Expected HTTP status 400, received 201",
          "excerptTruncated": false
        }
      ]
    },
    {
      "id": "f-aa25fa7048c8",
      "category": "test_modified",
      "severity": "info",
      "ruleId": "diff.tests_modified",
      "title": "Pull request modified test files",
      "titleTruncated": false,
      "message": "The PR diff changed 1 test file relative to the base commit.",
      "messageTruncated": false,
      "totalCount": 1,
      "evidenceTruncated": false,
      "provenance": "diff_analysis",
      "evidence": [
        {
          "kind": "diff_path",
          "sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "path": "test/person.test.js",
          "pathTruncated": false,
          "startLine": null,
          "endLine": null,
          "commandId": null,
          "exitCode": null,
          "testId": null,
          "excerpt": null,
          "excerptTruncated": false
        }
      ]
    }
  ],
  "findingsLimitExceeded": false,
  "summaryCounts": {
    "new_failure": 1,
    "already_failing": 0,
    "fixed": 0,
    "unchanged_pass": 0,
    "added": 0,
    "removed": 0,
    "flaky": 0,
    "inconclusive": 0,
    "infrastructure_error": 0
  },
  "totalDurationMs": 17300,
  "createdAt": "2026-12-29T10:00:00Z",
  "completedAt": "2026-12-29T10:00:19Z"
}
```

Referenced `AttemptTests` (head attempt 1) and `ComparisonList`:

```json
{
  "schemaVersion": 1,
  "attemptId": "44444444-4444-4444-8444-444444444444",
  "tests": [
    {
      "id": "create-person-rejects-missing-name-2eff81fc726f",
      "suite": "test/person.test.js",
      "suiteTruncated": false,
      "name": "create person > rejects missing name",
      "nameTruncated": false,
      "status": "failed",
      "durationMs": 19,
      "failureCode": "assertion",
      "summary": "Expected HTTP status 400, received 201",
      "summaryTruncated": false,
      "evidence": {
        "kind": "file_line",
        "sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "path": "test/person.test.js",
        "pathTruncated": false,
        "startLine": 18,
        "endLine": 28,
        "commandId": null,
        "exitCode": null,
        "testId": null,
        "excerpt": null,
        "excerptTruncated": false
      },
      "provenance": "reported_by_pr_run"
    }
  ]
}
```

```json
{
  "schemaVersion": 1,
  "evaluationId": "11111111-1111-4111-8111-111111111111",
  "comparisons": [
    {
      "testId": "create-person-rejects-missing-name-2eff81fc726f",
      "suite": "test/person.test.js",
      "suiteTruncated": false,
      "name": "create person > rejects missing name",
      "nameTruncated": false,
      "baseState": "passed",
      "headState": "failed",
      "class": "new_failure",
      "testFileChanged": "yes",
      "provenance": "reported_by_pr_run"
    }
  ]
}
```

#### Go Example (`EvaluationSummary` + referenced `AttemptTests` + `ComparisonList`)

`testFileChanged` is `"no"` because `testFilesChanged` is `false` (no test file in the PR diff changed). `"unknown"` is used **only** when `testFilesChanged` is `true` and a test cannot be mapped to a file.

`EvaluationSummary`:

```json
{
  "schemaVersion": 1,
  "id": "55555555-5555-4555-8555-555555555555",
  "projectId": "66666666-6666-4666-8666-666666666666",
  "prNumber": 17,
  "baseSha": "cccccccccccccccccccccccccccccccccccccccc",
  "headSha": "dddddddddddddddddddddddddddddddddddddddd",
  "source": "sandbox",
  "externalRunId": null,
  "provenance": "reported_by_pr_run",
  "configSource": {
    "ref": "base",
    "sha": "cccccccccccccccccccccccccccccccccccccccc",
    "path": ".vetted/review.yml",
    "sha256": "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
  },
  "status": "completed",
  "incompleteReason": null,
  "unconfirmedChange": false,
  "testFilesChanged": false,
  "changedTestFiles": [],
  "changedTestFilesTotal": 0,
  "changedTestFilesTruncated": false,
  "baseAttempts": [
    {
      "id": "77777777-7777-4777-8777-777777777777",
      "target": "base",
      "commitSha": "cccccccccccccccccccccccccccccccccccccccc",
      "attemptNumber": 1,
      "commandId": "go-unit",
      "runner": "go-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 0,
      "durationMs": 11200,
      "outputBytes": 2150,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "dddddddd-1111-4111-8111-111111111111",
        "sha256": "6666666666666666666666666666666666666666666666666666666666666666",
        "bytes": 330
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:10:00Z",
      "finishedAt": "2026-12-29T10:10:11Z"
    }
  ],
  "headAttempts": [
    {
      "id": "88888888-8888-4888-8888-888888888888",
      "target": "head",
      "commitSha": "dddddddddddddddddddddddddddddddddddddddd",
      "attemptNumber": 1,
      "commandId": "go-unit",
      "runner": "go-test",
      "status": "completed",
      "ignoredForReduction": false,
      "exitCode": 0,
      "durationMs": 10940,
      "outputBytes": 2080,
      "outputTruncated": false,
      "testsLimitExceeded": false,
      "duplicateTestIds": false,
      "duplicateTestCount": 0,
      "testsCount": 1,
      "testsRef": {
        "kind": "attempt_tests",
        "id": "eeeeeeee-1111-4111-8111-111111111111",
        "sha256": "7777777777777777777777777777777777777777777777777777777777777777",
        "bytes": 330
      },
      "logTailRef": null,
      "incompleteReason": null,
      "startedAt": "2026-12-29T10:10:12Z",
      "finishedAt": "2026-12-29T10:10:23Z"
    }
  ],
  "comparisonsRef": {
    "kind": "comparison_list",
    "id": "ffffffff-1111-4111-8111-111111111111",
    "sha256": "8888888888888888888888888888888888888888888888888888888888888888",
    "bytes": 336
  },
  "comparisonsCount": 1,
  "findings": [],
  "findingsLimitExceeded": false,
  "summaryCounts": {
    "new_failure": 0,
    "already_failing": 0,
    "fixed": 0,
    "unchanged_pass": 1,
    "added": 0,
    "removed": 0,
    "flaky": 0,
    "inconclusive": 0,
    "infrastructure_error": 0
  },
  "totalDurationMs": 22140,
  "createdAt": "2026-12-29T10:10:00Z",
  "completedAt": "2026-12-29T10:10:23Z"
}
```

Referenced `AttemptTests` (head attempt 1) and `ComparisonList`:

```json
{
  "schemaVersion": 1,
  "attemptId": "88888888-8888-4888-8888-888888888888",
  "tests": [
    {
      "id": "testcreatetask-invalid-age-dd8405cd95f7",
      "suite": "example.com/tasksapi",
      "suiteTruncated": false,
      "name": "TestCreateTask/invalid_age",
      "nameTruncated": false,
      "status": "passed",
      "durationMs": 11,
      "failureCode": null,
      "summary": null,
      "summaryTruncated": false,
      "evidence": null,
      "provenance": "reported_by_pr_run"
    }
  ]
}
```

```json
{
  "schemaVersion": 1,
  "evaluationId": "55555555-5555-4555-8555-555555555555",
  "comparisons": [
    {
      "testId": "testcreatetask-invalid-age-dd8405cd95f7",
      "suite": "example.com/tasksapi",
      "suiteTruncated": false,
      "name": "TestCreateTask/invalid_age",
      "nameTruncated": false,
      "baseState": "passed",
      "headState": "passed",
      "class": "unchanged_pass",
      "testFileChanged": "no",
      "provenance": "reported_by_pr_run"
    }
  ]
}
```

## 2. Test Identity, Retry Policy, Status Derivation, and Classification

### 2.1 Canonical Test Identity

Every test is identified by a deterministic hash computed from the **full, unshortened** normalized `(suite, name)` values **before** display shortening:

1. **`suite` normalization:** POSIX-relative test file path for Node (collapse `//`, strip leading `./`, reject `..` and leading `/`), or Go module package import path for Go.
2. **`name` normalization:** Hierarchy joined with `>` for nested JS/TS suites (`describe > it`) or `/` for Go subtests (`TestParent/subtest`), Unicode NFC normalized, trimmed of leading/trailing whitespace.
3. **Canonical `id`:** `<slug>-<hash>` where:
   - `hash` is the first `12` lowercase hex chars of `SHA-256(utf8(fullSuite) + "\0" + utf8(fullName))`.
   - `slug` is `fullName` lowercased, non-`[a-z0-9]+` collapsed to `-`, leading/trailing `-` trimmed, fallback `'test'`, truncated to at most `51` chars (so `slug + '-' + hash` is always `<= 64` chars, matching `^[a-z0-9-]{1,64}$`).
4. **Duplicate IDs (per-test, not whole attempt):** If the same `id` appears more than once in one attempt:
   - Set `attempt.duplicateTestIds = true` and increment `attempt.duplicateTestCount`.
   - If **any** duplicate copy on `head` has raw status `'failed'` or `'error'`, set `headSawFailure = true` for that `testId` (and because the attempt has a duplicate for this `testId`, `headIsCleanFlaky` is `false` — Rules 1–3 below guarantee the failure is **never** hidden).
   - If **no** copy failed (for example, two `passed` copies or `passed` + `skipped`), reduce only that `testId` to `'incomplete'` (`inconclusive`).
   - Non-duplicated tests in the same attempt are unaffected, and the attempt stays `'completed'` unless another limit failed.
5. **Renames:** A renamed test or moved suite produces a new `id`: the old `id` classifies as `removed` (if head completed cleanly) and the new `id` as `added` or `new_failure`.

### 2.2 Per-Side State Reduction

Before comparing `base` and `head`, exclude any attempt with `ignoredForReduction === true` (an `'infra_error'` attempt with no recorded test failures that was superseded by a `'completed'` retry on the same side).

- **Raw test status normalization:** Raw `'error'` maps to `'failed'` (preserving `failureCode`). Raw `'timeout'` stays `'timeout'`.
- **Head failure signals (computed per `testId` across all non-ignored `head` attempts):**
  - **`headSawFailure`:** `true` if **any** non-ignored `head` attempt — completed or not, duplicated or not — recorded raw `'failed'` or `'error'` for this `testId`.
  - **`headIsCleanFlaky`:** `true` **only** when `head` has `2` non-ignored `'completed'` attempts, **no** non-ignored non-`'completed'` attempt, **no** duplicate entries for this `testId`, and the two completed attempts disagree on normalized status.
  - **`headConfirmedFail`:** `headSawFailure && !headIsCleanFlaky`. _(A later timeout, failed retry, or duplicate copy never clears `headConfirmedFail`.)_
- **Non-completed invariant:** **If any non-ignored attempt on a side did not complete (`status !== 'completed'`), that side can never reduce to `'passed'`.**

Apply in order for each side (`base` and `head`):

1. If the side has zero non-ignored attempts, or **every** non-ignored attempt is `'infra_error' | 'oom_killed'`, state is **`infra_error`**.
2. If **any** non-ignored attempt is `'install_failed' | 'build_failed' | 'unexplained_exit_failure'`, state is **`run_failed`**. _(Never becomes `added`, `removed`, `fixed`, or `passed`.)_
3. If **any** non-ignored attempt is not `'completed'` (e.g., `'incomplete'`, `'timed_out'`, or mixed `'completed'` + non-`'completed'`), OR this `testId` was duplicated on this side, OR this `testId` has raw status `'incomplete'`, state is **`incomplete`**.
4. Now all non-ignored attempts on this side are `'completed'` with no duplicates for this `testId`. If there are `2` attempts and normalized status differs between them (including present in one and absent in the other), state is **`flaky`**.
5. Otherwise, all non-ignored attempts agree: return that normalized status (`'passed'`, `'failed'`, `'skipped'`, `'timeout'`, or `'absent'`).

### 2.3 Retry Policy and Budget Counting

- **Attempt limit includes all retries:** Every attempt — whether initial run, flaky confirmation, or `infra_error` retry — counts toward the hard cap of **`2` attempts per side** (`4` total attempts per evaluation) and toward the **`1,500s` total wall-clock budget**.
- **When attempt 2 runs:**
  - If attempt 1 on a side ended in `'infra_error'` (with no recorded failed tests) and time remains, retry that side once (attempt 2). If attempt 2 ends in `'completed'`, mark attempt 1 `ignoredForReduction: true`.
  - After attempt 1 completes cleanly on both sides, if **any** test would classify as `new_failure` or `fixed`, run **attempt 2 on both `base` and `head`** (provided the side still has an attempt remaining and enough budget remains).
- **When attempt 2 does NOT run:**
  - Attempt 1 completed on both sides with zero `new_failure` and zero `fixed` tests; or
  - Attempt 1 hit a deterministic limit overflow (`tests_limit_exceeded`, `output_limit_exceeded`, `findings_limit_exceeded`, `invalid_report`, `payload_limit_exceeded`); or
  - A side already used attempt 2 for an `infra_error` retry (set `unconfirmedChange: true` on `EvaluationSummary` if a `new_failure`/`fixed` confirmation could not run — never claim confirmed stability); or
  - Insufficient budget remains in `1,500s` (if a `new_failure`/`fixed` confirmation retry could not fit, set `status: 'incomplete'`, `incompleteReason: 'total_timeout'`).

Reaching `attemptNumber = 2` is normal operation and does **not** make the evaluation `incomplete`.

### 2.4 Deriving `EvaluationSummary.status` and GitHub Check Display

Apply in order (first match wins):

1. `'infrastructure_error'` — Evaluation aborted before launching either side due to infrastructure failure, **or** **every** non-ignored attempt on `base` (or on `head`) ended in `'infra_error' | 'oom_killed'`.
2. `'incomplete'` — **Any** non-ignored attempt on either side has `status !== 'completed'`, **or** `comparisonsCount > 4000`, **or** `findingsLimitExceeded === true`, **or** any structural/output/payload/time limit was exceeded (including `total_timeout` skipping a required confirmation retry).
3. `'completed'` — Every non-ignored attempt on both sides has `status === 'completed'` and all structural limits passed.

**Deriving `EvaluationSummary.incompleteReason` (when `status === 'incomplete'`, first match wins):**

1. `'total_timeout'` — Total `1,500s` evaluation wall-clock budget was exhausted (including skipping a required confirmation retry).
2. `'attempt_timeout'` — Any non-ignored attempt ended in `'timed_out'`.
3. `'run_failed'` — Any non-ignored attempt ended in `'install_failed' | 'build_failed' | 'unexplained_exit_failure'`. _(Evaluation-level reason only; those attempts already carry their own `AttemptSummary.status`.)_
4. `'invalid_report'` — Any non-ignored attempt hit `invalid_report` (missing report, malformed JSON, schema violation, or invalid finding/test ID shape).
5. `'output_limit_exceeded'` — Any non-ignored attempt exceeded `16 MiB` combined stdout + stderr.
6. `'tests_limit_exceeded'` — Any non-ignored attempt exceeded `2,000` tests.
7. `'comparisons_limit_exceeded'` — `comparisonsCount > 4,000`.
8. `'findings_limit_exceeded'` — `findingsLimitExceeded === true`.
9. `'payload_limit_exceeded'` — Any serialized `EvaluationSummary` (`2 MiB`), `AttemptTests` (`5 MiB`), or `ComparisonList` (`4 MiB`) exceeded its byte cap.

Time limits take precedence because they explain why execution stopped early; `run_failed` precedes report and limit reasons because an install/build failure or unexplained exit invalidates the run itself; `invalid_report` precedes count/size limits because malformed output cannot be trusted for counts.

**Positive rule for a clean-looking GitHub check:** Although the Check Run conclusion defaults to `neutral` (ADR-015; note that `neutral` still satisfies a required status check on GitHub), the rendered title/summary may look clean **only if all** of the following hold:

1. `EvaluationSummary.status === 'completed'`.
2. **At least one test passed on `head`** (`headState === 'passed'`). _(Zero-test runs and all-skipped runs cannot look clean.)_
3. `unconfirmedChange === false`.
4. **No finding has severity above `'info'`** (every item in `findings[]` has `severity === 'info'`).
5. **Every** comparison in `ComparisonList` is one of:
   - `class === 'unchanged_pass'`,
   - `class === 'added'` **and** `headState === 'passed'`,
   - `class === 'fixed'` _(note: if `testFileChanged === 'yes'`, condition 4 already fails via `test.fixed_in_modified_file`)_, or
   - `baseState === 'skipped'` **and** `headState === 'skipped'`.

In **all** check summaries (clean or not), always display **skipped counts** (including tests skipped on both `base` and `head`, `passed` -> `skipped`, `failed` -> `skipped`, and `added` skipped) and explicitly state when **`testFilesChanged === true`** (including `changedTestFilesTotal`).

### 2.5 Deterministic Classification Rule Order

Apply rules **top to bottom**; the **first matching rule wins**, so every test receives **exactly one class**. No two rules overlap.

| Priority | Class                  | Rule                                                                                                                                           | Counts as Pass?  | Aggregated Finding                                                             |
| -------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------ |
| 1        | `new_failure`          | `headConfirmedFail === true` AND `baseState` in `{ 'passed', 'skipped', 'absent' }`                                                            | No               | `test.new_failure` (`high`)                                                    |
| 2        | `already_failing`      | `headConfirmedFail === true` AND `baseState === 'failed'` AND `headState === 'failed'` _(both sides completed cleanly, no duplicates)_         | No               | —                                                                              |
| 3        | `inconclusive`         | `headConfirmedFail === true` _(here `baseState` is unknown/uncertain, or `baseState === 'failed'` with unfinished/duplicated `head`)*          | No               | `test.head_failed` (`high`)                                                    |
| 4        | `infrastructure_error` | `baseState === 'infra_error'` OR `headState === 'infra_error'`                                                                                 | No               | `run.head_oom_killed` (`high`) / `run.base_oom_killed` (`medium`) if OOM       |
| 5        | `inconclusive`         | `baseState` or `headState` in `{ 'run_failed', 'incomplete', 'timeout' }`                                                                      | No               | `test.head_timeout` (`medium`) if `headState === 'timeout'`; `run.*` findings  |
| 6        | `flaky`                | `baseState === 'flaky'` OR `headState === 'flaky'`                                                                                             | No               | `test.head_failed` (`high`) **if `headSawFailure === true`**                   |
| 7        | `added`                | `baseState === 'absent'` AND `headState` in `{ 'passed', 'skipped' }`                                                                          | No\*             | —                                                                              |
| 8        | `removed`              | `baseState` in `{ 'passed', 'failed', 'skipped' }` AND `headState === 'absent'`                                                                | No               | `test.removed` (`medium`)                                                      |
| 9        | `inconclusive`         | (`headState === 'skipped'` AND `baseState` in `{ 'passed', 'failed', 'skipped' }`) OR (`baseState === 'skipped'` AND `headState === 'passed'`) | No               | `test.passed_then_skipped` (`medium`) or `test.failed_then_skipped` (`medium`) |
| 10       | `fixed`                | `baseState === 'failed'` AND `headState === 'passed'` _(both sides completed cleanly)*                                                         | No\*             | `test.fixed_in_modified_file` (`medium`) when `testFileChanged === 'yes'`      |
| 11       | `unchanged_pass`       | `baseState === 'passed'` AND `headState === 'passed'`                                                                                          | Yes (only class) | —                                                                              |

**Universal `test.head_failed` invariant:** `if headSawFailure === true && class !== 'new_failure' && class !== 'already_failing'`, add the test to the aggregated `test.head_failed` (`high`) finding. (Rules 3 and 6 cover every reachable case where this holds.)

\*`added` and `fixed` display their `headState` separately and remain labeled `"reported by the PR run"`, never verified proof.

### 2.6 Decision Table

When `headConfirmedFail` is `false` and neither side is `infra_error`, `run_failed`, `incomplete`, `timeout`, or `flaky` (caught by Rules 1–6):

| `baseState` \ `headState` | `passed`                              | `failed` (incl. raw `error`)      | `skipped`                                     | `absent`                     |
| ------------------------- | ------------------------------------- | --------------------------------- | --------------------------------------------- | ---------------------------- |
| `passed`                  | `unchanged_pass`                      | _(via Rule 1: `new_failure`)_     | `inconclusive` (`+ test.passed_then_skipped`) | `removed` (`+ test.removed`) |
| `failed` (incl. `error`)  | `fixed` (`+` finding if file changed) | _(via Rule 2: `already_failing`)_ | `inconclusive` (`+ test.failed_then_skipped`) | `removed` (`+ test.removed`) |
| `skipped`                 | `inconclusive`                        | _(via Rule 1: `new_failure`)_     | `inconclusive` (allowed if clean)             | `removed` (`+ test.removed`) |
| `absent`                  | `added` (allowed if clean)            | _(via Rule 1: `new_failure`)_     | `added` (not clean)                           | _(n/a)_                      |

When `headConfirmedFail` is `true` (Rules 1–3; holds even if a later `head` attempt timed out, failed to run, or had duplicate entries):

| `baseState`                                                   | `head` state / attempts                                            | Class             | Finding                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------- | --------------------------- |
| `passed`, `skipped`, `absent`                                 | Any (completed, unfinished, or duplicated)                         | `new_failure`     | `test.new_failure` (`high`) |
| `failed`                                                      | `failed` (all completed, no duplicates)                            | `already_failing` | —                           |
| `failed`                                                      | Unfinished or duplicated (`infra_error`/`run_failed`/`incomplete`) | `inconclusive`    | `test.head_failed` (`high`) |
| `infra_error`, `run_failed`, `incomplete`, `timeout`, `flaky` | Any (completed, unfinished, or duplicated)                         | `inconclusive`    | `test.head_failed` (`high`) |

When `headConfirmedFail` is `false` and a side is non-clean:

- Either side `infra_error` -> `infrastructure_error` (Rule 4).
- Either side `run_failed`, `incomplete`, or `timeout` -> `inconclusive` (Rule 5; `+ test.head_timeout` if `headState === 'timeout'`; **never** `added`, `removed`, `fixed`, or `unchanged_pass`).
- Either side `flaky` -> `flaky` (Rule 6; **`+ test.head_failed` (`high`) if `headSawFailure === true`**).

**No uncertain case ever counts as a pass.**

### 2.7 Problem-by-Problem Walkthrough

| #   | Scenario                                                                                              | Resulting State / Class                                                                                             | Finding / Check Effect                                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1a  | Head attempt 1 `completed` (`failed`), attempt 2 `timed_out`; base `passed`                           | `headSawFailure: true`, `headIsCleanFlaky: false`, `headConfirmedFail: true` -> **`new_failure`** (Rule 1)          | `test.new_failure` (`high`) + `run.head_timed_out` (`high`); `status: incomplete`; later timeout does **not** make it `inconclusive` |
| 1b  | Head times out after reporting `TestA` as `failed`; base `run_failed` (unknown)                       | `headConfirmedFail: true`, `baseState: run_failed` -> **`inconclusive`** (Rule 3)                                   | `test.head_failed` (`high`) + `run.head_timed_out` (`high`) + `run.base_*` (`medium`)                                                |
| 1c  | Head times out after reporting `TestB` as `passed`; base `failed`                                     | `headSawFailure: false`, `headState: incomplete` (never `passed`), **never** `fixed` -> **`inconclusive`** (Rule 5) | `run.head_timed_out` (`high`); `status: incomplete`                                                                                  |
| 1d  | Head attempt 1 `completed` (`failed`), attempt 2 `completed` (`passed`), no duplicates; base `passed` | `headSawFailure: true`, `headIsCleanFlaky: true`, `headConfirmedFail: false` -> **`flaky`** (Rule 6)                | **`test.head_failed` (`high`)**; check may **not** look clean                                                                        |
| 1e  | Head attempt 1 `completed` (`failed`), attempt 2 `completed` (`failed`), no duplicates; base `failed` | `headConfirmedFail: true`, `baseState: failed`, `headState: failed` -> **`already_failing`** (Rule 2)               | No `test.head_failed` (class is `already_failing`)                                                                                   |
| 1f  | Head attempt 1 `completed` (`failed`), attempt 2 `timed_out`; base `failed`                           | `headConfirmedFail: true`, `baseState: failed`, `headState: incomplete` -> **`inconclusive`** (Rule 3)              | `test.head_failed` (`high`) + `run.head_timed_out` (`high`); `status: incomplete`                                                    |
| 2   | Duplicate `testId` on head where copy 1 `passed` and copy 2 `failed`; base `passed`                   | `headSawFailure: true`, `headIsCleanFlaky: false`, `headConfirmedFail: true` -> **`new_failure`** (Rule 1)          | `test.new_failure` (`high`); `duplicateTestIds: true`, `duplicateTestCount: 1`; other tests unaffected                               |
| 3   | One Go package fails to build while another fails a test; `TestC` is missing                          | Attempt status is **`build_failed`** (not `completed`); missing `TestC` -> **`inconclusive`** (never `removed`)     | `run.head_build_failed` (`high`); failing test still kept via Rule 1 or Rule 3                                                       |
| 4   | Head fails to run while base also failed to run                                                       | Both run failures reported regardless of the other side                                                             | `run.head_*` (`high`) **and** `run.base_*` (`medium`); `status: incomplete` / `infrastructure_error`                                 |
| 5   | Removed test, `failed` -> `skipped`, and head test `timeout`                                          | `removed` (Rule 8), `inconclusive` (Rule 9), `inconclusive` (Rule 5)                                                | `test.removed` (`medium`), `test.failed_then_skipped` (`medium`), `test.head_timeout` (`medium`)                                     |
| 6   | Base attempt 1 `infra_error` (no failed tests), attempt 2 `completed` (`passed`)                      | Attempt 1 has `ignoredForReduction: true` -> ignored; `baseState: passed`                                           | Counts toward 2-attempt side cap & `1,500s` budget; `unconfirmedChange: true` if retry needed                                        |
| 7a  | Zero tests on both `base` and `head` (`comparisonsCount: 0`, no test passed on `head`)                | `status: completed`, no comparisons                                                                                 | Check **cannot** look clean (fails condition 2: at least one test must pass on `head`)                                               |
| 7b  | All tests `skipped` on both `base` and `head` (no test passed on `head`)                              | Every comparison is `inconclusive` (Rule 9)                                                                         | Check **cannot** look clean (fails condition 2); skipped counts shown                                                                |
| 7c  | `unchanged_pass` + one test `skipped` on both sides + `diff.tests_modified` (`info`), clean status    | `unchanged_pass` + `inconclusive` (both skipped)                                                                    | Check **may** look clean (all 5 conditions hold); displays skipped count and notes `testFilesChanged: true`                          |

## 3. Limits, Storage Split, and Incomplete Semantics

### 3.1 Structural Limits (Exceeding -> `incomplete`)

| Limit                                  | Value      | `incompleteReason`           | Reason                                                                                                                                                        |
| -------------------------------------- | ---------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tests per attempt (`AttemptTests`)     | `2,000`    | `tests_limit_exceeded`       | Supports medium open-source suites (10× challenge mode's `200`) while bounding parsing and storage.                                                           |
| Distinct comparisons (`base ∪ head`)   | `4,000`    | `comparisons_limit_exceeded` | Covers the worst case where 2,000 base tests and 2,000 head tests are completely disjoint.                                                                    |
| Findings per evaluation                | `200`      | `findings_limit_exceeded`    | Aggregated `test.*` / `diff.*` findings use 1 slot per rule, so even 2,000 failures never overflow `200`.                                                     |
| Evidence pointers per finding          | `1..5`     | `invalid_report`             | Grounded findings without unbounded arrays; `totalCount` + `evidenceTruncated` preserve true counts.                                                          |
| Test `id` length                       | `64` chars | `invalid_report`             | Matches `^[a-z0-9-]{1,64}$` used in Vetted's feedback validator (`packages/feedback/src/render.ts`).                                                          |
| Raw combined stdout + stderr (PR mode) | `16 MiB`   | `output_limit_exceeded`      | Parsed **incrementally via streaming** to avoid buffering 16 MiB in worker RAM. _(Planned — see note below.)_                                                 |
| Redacted log tail per attempt          | `64 KiB`   | _(not incomplete)_           | Stored as `attempt_log_tail` artifact for dashboard debugging only; deleted with the evaluation; **never** posted to GitHub. Redaction is best effort.        |
| `EvaluationSummary` JSON size          | `2 MiB`    | `payload_limit_exceeded`     | Bounds PostgreSQL summary row (see exact JSON arithmetic below).                                                                                              |
| `AttemptTests` JSON size (each)        | `5 MiB`    | `payload_limit_exceeded`     | Fits `2,000` worst-case escaped `TestResult` records (see exact JSON arithmetic below).                                                                       |
| `ComparisonList` JSON size             | `4 MiB`    | `payload_limit_exceeded`     | Fits `4,000` worst-case escaped `TestComparison` records (see exact JSON arithmetic below).                                                                   |
| Attempts per side (`base`/`head`)      | `2` total  | _(not incomplete)_           | Includes `infra_error` and confirmation retries (`4` runs max). Sets `unconfirmedChange: true` if capped.                                                     |
| Wall-clock time per attempt            | `300s`     | `attempt_timeout`            | Bounds single-run hangs inside the sandbox.                                                                                                                   |
| Total evaluation wall-clock time       | `1,500s`   | `total_timeout`              | Fits `4 × 300s = 1,200s` of attempts (incl. infra retries) plus `300s` setup/diff/parsing overhead.                                                           |
| Non-ignored attempt run failure        | _(n/a)_    | `run_failed`                 | Evaluation-level reason when any non-ignored attempt ended in `install_failed`, `build_failed`, or `unexplained_exit_failure` (see Section 2.4 for priority). |

**Current sandbox support vs planned raw output limit:** Today, `@grader/sandbox` enforces `SANDBOX_LIMIT_DEFAULTS.maxOutputBytes = 256 KiB` (`262,144 B`) and `SANDBOX_LIMIT_MAXIMA.maxOutputBytes = 1 MiB` (`1,048,576 B`) in `packages/sandbox/src/types.ts`, and `OutputCollector` (`packages/sandbox/src/output-collector.ts`) buffers stdout/stderr in memory. Raising the ceiling to **`16 MiB` (`16,777,216 B`) with streaming line-by-line parsing** is a **planned change** for PR review mode (not built yet); challenge mode's `1 MiB` maximum remains unchanged.

If the parser fails to produce valid structured output (missing report, malformed JSON, schema violation), the attempt is marked `status: 'incomplete'` with `incompleteReason: 'invalid_report'`.

### 3.2 Shortened Display Limits (Escaped UTF-8 JSON Bytes, **Not** `incomplete`)

Every limit below is measured in **UTF-8 bytes after `JSON.stringify` escaping** (excluding surrounding quotes). Shortening trims whole Unicode code points until `Buffer.byteLength(JSON.stringify(value), 'utf8') - 2 <= maxBytes`, sets the explicit flag, and **does not** mark the evaluation `incomplete`:

| Field              | Max Escaped JSON Bytes   | Flag / Count Field                                    | Identity / Accuracy Guarantee                        |
| ------------------ | ------------------------ | ----------------------------------------------------- | ---------------------------------------------------- |
| `suite`            | `200 B`                  | `suiteTruncated`                                      | `testId` is hashed from the **full** `suite`.        |
| `name`             | `256 B`                  | `nameTruncated`                                       | `testId` is hashed from the **full** `name`.         |
| `summary`          | `512 B`                  | `summaryTruncated`                                    | Dashboard-only diagnostic excerpt.                   |
| `title`            | `120 B`                  | `titleTruncated`                                      | Plain-text headline.                                 |
| `message`          | `1,024 B`                | `messageTruncated`                                    | Dashboard-only explanation.                          |
| `path`             | `256 B`                  | `pathTruncated`                                       | Display only; full path used internally for diffing. |
| `excerpt`          | `512 B`                  | `excerptTruncated`                                    | Dashboard-only snippet.                              |
| `changedTestFiles` | `100` items (`256 B` ea) | `changedTestFilesTotal` + `changedTestFilesTruncated` | True total preserved; first 100 sorted paths kept.   |

### 3.3 Worst-Case Serialized JSON Size Arithmetic

Because every free-text field is capped in **escaped JSON UTF-8 bytes**, multi-byte UTF-8 and `\u00xx` escapes **cannot exceed** these exact ceilings (computed directly with `Buffer.byteLength(JSON.stringify(...), 'utf8')`, including wrapper objects and commas):

- **`EvidencePointer` (max):** **`1,117 B`**
- **`TestResult` (max):** **`2,377 B`**
  - `AttemptTests` (`2,000` tests + wrapper + commas): **`4,756,080 B` (`4.536 MiB`)** -> cap **`5 MiB` (`5,242,880 B`)**
- **`TestComparison` (max):** **`760 B`**
  - `ComparisonList` (`4,000` comparisons + wrapper + commas): **`3,044,089 B` (`2.903 MiB`)** -> cap **`4 MiB` (`4,194,304 B`)**
- **`Finding` (max, 5 `EvidencePointer`s + `totalCount` + `evidenceTruncated`):** **`7,046 B`**
  - `200` findings + commas: **`1,409,399 B`**
- **`AttemptSummary` (max, incl. `logTailRef`):** **`~950 B`** (`4 × 950 = 3,800 B`)
- **`changedTestFiles` (max, 100 × `256 B`):** **`25,901 B`**
- **`EvaluationSummary` total (max, incl. `~1,500 B` metadata/refs):** **`~1,440,600 B` (`1.374 MiB`)** -> cap **`2 MiB` (`2,097,152 B`)**
- **Combined worst-case per evaluation (all artifacts):** `2 + (4 × 5) + 4 + (4 × 0.0625) = 26.25 MiB` hard ceiling.

## 4. Untrusted PR Data: Validation and Display

Every value originating from a PR run (test `suite`, `name`, `summary`, `excerpt`, `path`, linter/finding messages, and any future `github_actions` import payload) is **untrusted attacker-controlled input**.

### Validation Rules

1. **Strict schema parsing:** Reject unknown keys, wrong types, non-finite numbers, and invalid enums.
2. **Character sanitization:** Reject NUL (`\0`). Strip C0/DEL control chars (except `\t` and `\n` in multi-line fields `summary`, `message`, `excerpt`), ANSI escape sequences, and Unicode Bidi/invisible formatting characters (`U+200B`–`U+200F`, `U+202A`–`U+202E`, `U+2066`–`U+2069`, `U+FEFF`).
3. **Path safety:** Every `path` and `suite` file path must be normalized POSIX-relative; reject leading `/`, Windows drive letters, `\`, `.` / `..` segments, and URL schemes.
4. **No execution or query interpolation:** Never place any PR-run field into shell commands, filesystem paths, Docker flags, or string-built SQL.
5. **Secret redaction:** Run pattern-based redaction on `summary`, `message`, and `excerpt` before persistence and never store raw tokens, private keys, or full environment dumps.
6. **Escaped-byte-safe shortening:** Trim whole Unicode code points until `Buffer.byteLength(JSON.stringify(value), 'utf8') - 2 <= maxBytes`, never splitting surrogate pairs, and always set the paired `*Truncated` flag.

### Display Rules

- **GitHub Check Run / PR comments:** Render exclusively from fixed templates, integer `summaryCounts`, finding `totalCount`, validated `ruleId` codes, and canonical `testId`s (`^[a-z0-9-]{1,64}$`). Never echo raw test `name`, `summary`, `message`, `excerpt`, `attempt_log_tail` contents, unapproved file paths, usernames, `@` mentions, `#` references, URLs, HTML, or numeric scores (consistent with ADR-013). Render a clean-looking summary only when all five positive conditions in Section 2.4 hold; always show skipped counts and note when `testFilesChanged === true`.
- **Dashboard:** Render every untrusted string (including any `attempt_log_tail` artifact) strictly as an escaped React text node (never `dangerouslySetInnerHTML` or Markdown/HTML parsing). Always display the provenance badge (`"reported by the PR run"`, `"base config"`, `"diff analysis"`, or `"system"`), indicate when any `*Truncated` flag or `unconfirmedChange` is `true`, and never turn untrusted text into clickable links. Pair with strict Content-Security-Policy headers (gap tracked in `docs/threat-model.md` `T-32`). Redacted log tails are **dashboard-only**, deleted with their evaluation, and **redaction is best effort** (novel secret formats may survive pattern matching, so never treat stored log tails as safe to share publicly).
- **Logs:** Emit single-line JSON via Pino; omit full test arrays, `summary`, `excerpt`, and raw stdout/stderr from application logs.

## 5. Impact on ADR-015 Open Questions

| ADR-015 Question                              | Status                 | Notes                                                                                                                                                                                                                                   |
| --------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1 Mutual exclusivity enforcement             | **Open**               | Data model step (shared `registered_repos` table, trigger, or transactional guard).                                                                                                                                                     |
| #2 Contributor identity & approval binding    | **Open**               | Data model / intake step (numeric GitHub ID, first-time definition, SHA binding).                                                                                                                                                       |
| #3 Who may approve runs                       | **Open**               | Approval workflow & auth step (dashboard vs GitHub comment/workflow approval).                                                                                                                                                          |
| #4 Base-branch config & command format        | **Open**               | Config schema step (file path, allowed runtimes/commands, resource caps). Only the `ConfigSource` provenance pointer is fixed here.                                                                                                     |
| #5 Base-commit execution & caching            | **Partially answered** | Pinning `baseSha` and `headSha`, retry/budget rules, `infra_error` ignore rule, and `ComparisonList` are defined here; base-SHA caching and force-push cancellation remain open.                                                        |
| #6 Findings & test-result contract            | **Answered**           | Split summary/list records, real SHA-256 test IDs, 11-rule order, decision table, `headSawFailure` / `headIsCleanFlaky` / `headConfirmedFail`, aggregated findings, `testFileChanged`, and exact escaped-byte limits are defined above. |
| #7 GitHub feedback surface                    | **Partially answered** | Template-only sanitization and the positive clean-check rule (Section 2.4) are fixed here; Check Run vs PR comment layout and exact copy remain open.                                                                                   |
| #8 Dependency installation & sandbox boundary | **Open**               | Runtime hardening step (gVisor/Firecracker/ephemeral VMs, egress proxy, `--ignore-scripts`, streaming `16 MiB` sandbox output).                                                                                                         |
| #9 Rate limits, quotas, and retention         | **Open**               | Operational policy & data model step (per-project concurrency, debouncing, contributor data retention, artifact GC).                                                                                                                    |
| #10 Future Actions import boundary            | **Answered**           | `source: 'sandbox' \| 'github_actions'`, `externalRunId`, and `provenance: 'reported_by_pr_run'` are built into `EvaluationSummary` (auth/OIDC remains for later).                                                                      |
| #11 Dashboard access model                    | **Open**               | Auth & multi-tenancy step (per-project maintainer scoping vs shared `users`).                                                                                                                                                           |

## Consequences

### Positive

- No failure observed on `head` — even inside an unfinished attempt, partial build failure, or duplicate-ID collision — can disappear silently or look like `removed`/`fixed`/`passed`.
- Aggregating test findings (`totalCount` + up to 5 evidence pointers) keeps `EvaluationSummary` bounded even when thousands of tests fail.
- Escaped UTF-8 JSON byte caps eliminate worst-case expansion surprises (`2 + 4×5 + 4 + 4×0.0625 = 26.25 MiB` hard ceiling per evaluation).
- Raising raw output to `16 MiB` with streaming parsing (once built) accommodates verbose open-source test runners without buffering raw output in worker memory.

### Costs and Risks

- **Sandbox work still required:** `@grader/sandbox` currently caps combined output at `1 MiB` (`maxOutputBytes`) and buffers in memory (`OutputCollector`); implementing `16 MiB` streaming parsing is deferred to the PR review runner build.
- **More storage plumbing:** Separate `AttemptTests` and `ComparisonList` artifacts require garbage collection alongside `EvaluationSummary` during retention sweeps.
- **2-attempt cap includes `infra_error` retries:** If attempt 1 hits `infra_error` and attempt 2 hits a `new_failure`, no attempt 3 runs (`unconfirmedChange: true`), keeping compute strictly bounded at `4` runs / `1,500s`.
- **Still vulnerable to same-process forgery:** Honest provenance labeling (`"reported by the PR run"`), duplicate isolation, and `testFileChanged` context mitigate misleading signals, not hostile code executing inside a project's own test process.
