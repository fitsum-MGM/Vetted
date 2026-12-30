# ADR-012: Deterministic Integer Scoring Model and Advisory Adjustments

Status: Accepted  
Date: 2026-12-03

## Context

Vetted evaluates untrusted candidate submissions in isolated Docker sandboxes and produces a structured `HarnessReport` alongside runner `findings`. The scoring layer must turn those signals into an explainable, reproducible score that:

- Remains accurate and fair while `quality` and `documentation` analysis are deferred to Phase 10.
- Distinguishes candidate-caused failures (such as failing tests or missing entrypoints) from infrastructure or harness failures.
- Handles occasional transient server/network flakiness inside the sandbox without allowing unbounded retries.
- Supports human reviewer overrides with a complete, tamper-evident audit trail.

See [docs/scoring.md](../scoring.md) for the full scoring formulas, configuration schema, and worked examples.

## Decision

1. **Re-weight over measured categories instead of scoring unmeasured ones as zero:** While `quality` and `documentation` are unmeasured (`status: 'not_measured'`, `score: null`), `partial` is set to `true` (when their weights are `> 0`) and `total` is computed by re-normalizing only over the measured categories (`functional`, `checklist`, `hygiene`).
2. **Use integer level points for functional tests (`required: 2`, `recommended: 1` by default):** Each test contributes `levelPoints[level]` to `possible` and earns those points only when `status === 'passed'` (`failed`, `error`, and `skipped` earn `0`).
3. **Separate candidate-caused from environment-caused outcomes:** `classifyRunnerResult` treats non-null reports and null reports with `missing_entry` as scorable, while `runner_error`, `runner_timeout`, `harness_timeout`, `harness_failed`, `output_truncated`, `too_many_tests`, `out_of_memory`, and `no_report` without `missing_entry` end the run without creating a `results` row.
4. **Score `quality` and `hygiene` as `0` on `missing_entry`:** When runner findings include `missing_entry` (for either `node-crud` or `go-api`), there is no valid entry file to evaluate, so `hygiene` and `quality` (when measured) both score `0` with readable explanations in `details.findings` instead of defaulting to `100`. Other findings are unaffected, and previously stored results remain loadable without retroactive recalculation.
5. **Allow one re-run for flaky failure codes and compare attempts test by test:** If the first attempt is scorable with a report and at least one test has a code in `FLAKY_CODES` (`timeout` or `connection_error` with `status === 'failed' | 'error'`, or `budget_exceeded` with `status === 'skipped'`), the worker runs the runner one more time on the same read-only workspace and stores both attempts in `runner_output` (V2). Attempts are compared by test `id`: `flakyDetected` is `true` if any test status differs or appears in only one attempt; changed IDs are stored in optional `changedTestIds` (capped at `50`), shown only as a count in `summary` PR comments and as up to `10` validated IDs in `detailed` mode per [ADR-013](013-pr-feedback.md). Selection keeps attempt 1 on an unscorable retry (setting optional `retryIncomplete: true` so it is never reported as stable), picks the lower-scoring attempt (first on a tie) if any test regressed from `passed` or disappeared, picks the retry only if at least one test improved and every improved test had a temporary failure in attempt 1 (via the shared `isRetryableFlakyTest` predicate), and otherwise keeps attempt 1.
6. **Implement the scorer as a pure integer-hundredths function:** `scoreRun` and `effectiveScore` have no I/O, no clocks, and no randomness, performing all arithmetic in integer hundredths (`BigInt`) with half-up rounding to 2 decimal places.
7. **Keep reviewer adjustments append-only with atomic audit logging:** Adjustments are appended via `POST /results/:resultId/adjustments` (capped at 50 per result under a `SELECT ... FOR UPDATE` row lock) with no update or delete endpoints, and each insert writes an `audit_log` row (`action: 'score.adjustment.create'`, `target: resultId`) in the same database transaction.
8. **Treat all stored scores as advisory:** Both automated and effective scores (`advisory: true` in `GET /results/:resultId`) are decision-support signals for human reviewers, never an automatic pass/fail gate.

## Alternatives considered

- **Scoring unmeasured categories as `0`:** Rejected because a perfect submission under default weights would be capped at `75` instead of `100`, making automated totals misleading to reviewers.
- **Floating-point arithmetic with `Math.round`:** Rejected because IEEE 754 binary floating-point representation introduces rounding drift (e.g., `1.005 * 100 < 100.5`) and makes cross-run determinism harder to guarantee.
- **Mutable adjustment rows (`PATCH`/`DELETE`) or overwriting `score_total`:** Rejected because mutating historical adjustments weakens auditability; append-only deltas preserve both the automated `score_total` and the full adjustment history.
- **Retrying more than once or retrying all failures:** Rejected because deterministic failures (such as `status_mismatch`) waste sandbox capacity, and more than two attempts per job would lengthen worker tail latency.

## Consequences

### Good

- A perfect submission scores `100` today while `partial: true` and `unmeasured: ['quality', 'documentation']` make the incomplete coverage explicit.
- Pure integer-hundredths math guarantees identical outputs across repeated runs and shuffled test/finding arrays.
- Infrastructure and harness outages never pollute candidate `results` rows.
- Every reviewer adjustment is traceable via `score_adjustments` and `audit_log`.

### Costs and risks

- **Scores will shift in Phase 10:** When `quality` and `documentation` become measured, existing `scoringVersion: 1` results will differ from newly graded submissions; `scoringVersion` tracks which model produced each breakdown.
- **Conservative attempt selection prevents hidden regressions:** Comparing test by test ensures swapped failures with equal counts, disappearing tests, and assertion failures that transiently pass on retry cannot be masked by taking the higher score, while keeping new `retryAttempt` fields optional preserves compatibility with stored results.
- **Level points are a judgment call:** Weighting `required` at `2` and `recommended` at `1` is a convention rather than an objective constant; challenges can override it via `config.scoring.levelPoints`.
- **No editing of adjustments:** Mistakes in an adjustment note or delta cannot be edited or deleted—a reviewer must append a compensating adjustment.
