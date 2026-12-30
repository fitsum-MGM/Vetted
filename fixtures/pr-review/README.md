# PR Review Mode Acceptance Samples

Minimal, dependency-free Node.js (`node --test`) fixture pairs used to verify PR review evaluation contracts defined in [ADR-016](../../docs/adr/016-evaluation-contracts.md).

These directories are excluded from Vitest discovery, ESLint, and Prettier so intentionally failing or invalid samples (such as `head-load-failure`) do not interfere with repository checks. The verification test lives in `packages/runners/src/pr-review-fixtures.test.ts` and runs under `npm test`.

## Layout

Each case directory contains:

- `base/` — baseline commit project (`package.json`, `src/math.js`, `test/math.test.js`).
- `head/` — PR head commit project.
- `expected.json` — expected ADR-016 evaluation status, per-attempt raw outcomes, class per canonical test ID, finding rule IDs, `mayLookClean`, and any unresolved ADR-016 notes.

## Cases

| Case | `testFilesChanged` | Attempts (`base` / `head`) | Evaluation Status | Finding Rule IDs | `mayLookClean` |
| --- | --- | --- | --- | --- | --- |
| `stable-pass` | `false` | 1 / 1 | `completed` | `[]` | `true` |
| `stable-fail` | `false` | 1 / 1 | `completed` | `[]` | `false` |
| `flaky` | `false` | 2 / 2 | `completed` | `["test.head_failed"]` | `false` |
| `new-failure` | `false` | 2 / 2 | `completed` | `["test.new_failure"]` | `false` |
| `infrastructure-error` | `false` | 0 / 0 (fault before launch) | `infrastructure_error` | `[]` | `false` |
| `removed-test` | `true` | 1 / 1 | `completed` | `["diff.tests_modified", "test.removed"]` | `false` |
| `head-load-failure` | `false` | 1 / 1 | `incomplete` | `["run.head_build_failed"]` | `false` |
| `fixed-test` | `false` | 2 / 2 | `completed` | `[]` | `true` |

## Reproducible Flaky Switch

`flaky/head/src/math.js` uses a sample-only environment variable, `PR_REVIEW_SAMPLE_ATTEMPT`, instead of randomness:

- Unset or `"1"` (attempt 1): `unstable check` fails.
- `"2"` (attempt 2): `unstable check` passes.

The test file (`test/math.test.js`) is identical between `flaky/base` and `flaky/head` so `testFilesChanged` stays `false`.

## Injected Infrastructure Fault

`infrastructure-error/base` and `infrastructure-error/head` are both valid passing projects. Because repository code cannot be trusted to signal `infrastructure_error`, the fault (`missing_image` before launching either side) is declared under `injectedFault` in `infrastructure-error/expected.json` and must be injected by the test harness.

## Test ID Formula (ADR-016 Section 2.1)

With `suite = "test/math.test.js"`, every ID is `<slug>-<sha256_12>` computed from `utf8(suite) + "\0" + utf8(name)`:

- `adds numbers` → `adds-numbers-558f6a99b6f4`
- `subtracts numbers` → `subtracts-numbers-330e00a1a7bf`
- `handles negative sum` → `handles-negative-sum-3983768baff8`
- `unstable check` → `unstable-check-6dad489b0c51`

## Settled ADR-016 Rules

- **`infrastructure-error`**: Non-OOM infrastructure faults (such as `missing_image`) produce no finding; only OOM emits `run.head_oom_killed` / `run.base_oom_killed` (ADR-016 Section 1.4).
- **`head-load-failure`**: A test file or package load failure marks the attempt `build_failed` and is not recorded as a `TestResult` (even if `node --test` emits a file-level failure line). The evaluation has `status: "incomplete"` with `incompleteReason: "run_failed"` (ADR-016 Sections 1.2, 2.4, and 3.1).
