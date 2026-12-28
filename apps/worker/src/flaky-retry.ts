import type { RunnerResult, TestResult } from '@grader/runners';
import { classifyRunnerResult, scoreRun, type ScoringConfig } from '@grader/scoring';

export const FLAKY_CODES = new Set(['timeout', 'connection_error', 'budget_exceeded']);
const MAX_STORED_CHANGED_TEST_IDS = 50;

export interface FlakyRetrySummary {
  flakyDetected: boolean;
  initialPassed: number;
  initialTotal: number;
  retryPassed: number;
  retryTotal: number;
  changedTestIds?: string[];
  changedTestIdsTotal?: number;
  retryIncomplete?: boolean;
}

interface FlakyAttemptComparison {
  retryIncomplete: boolean;
  flakyDetected: boolean;
  changedTestIds: string[];
  changedTestIdsTotal: number;
  hasRegressionOrDisappeared: boolean;
  hasImproved: boolean;
  allImprovedWereTemporary: boolean;
}

/**
 * Shared predicate for temporary failure codes eligible for a single retry and
 * for allowing a recovered test to promote the retry attempt.
 */
export function isRetryableFlakyTest(test: { status: string; code?: string }): boolean {
  if (test.code === undefined || !FLAKY_CODES.has(test.code)) {
    return false;
  }
  // node-crud emits budget_exceeded on skipped tests when the harness total budget runs out.
  if (test.code === 'budget_exceeded') {
    return test.status === 'skipped';
  }
  return test.status === 'failed' || test.status === 'error';
}

function countReportTests(result: RunnerResult): { passed: number; total: number } {
  if (!result.report) {
    return { passed: 0, total: 0 };
  }
  const total = result.report.tests.length;
  let passed = 0;
  for (const t of result.report.tests) {
    if (t.status === 'passed') {
      passed += 1;
    }
  }
  return { passed, total };
}

function indexTestsById(tests: readonly TestResult[]): Map<string, TestResult> {
  const byId = new Map<string, TestResult>();
  for (const test of tests) {
    byId.set(test.id, test);
  }
  return byId;
}

function compareAttemptsByTestId(
  first: RunnerResult,
  second: RunnerResult,
): FlakyAttemptComparison {
  if (!classifyRunnerResult(second).scorable || second.report === null || first.report === null) {
    return {
      retryIncomplete: true,
      flakyDetected: false,
      changedTestIds: [],
      changedTestIdsTotal: 0,
      hasRegressionOrDisappeared: false,
      hasImproved: false,
      allImprovedWereTemporary: false,
    };
  }

  const firstById = indexTestsById(first.report.tests);
  const secondById = indexTestsById(second.report.tests);
  const allIds = Array.from(new Set([...firstById.keys(), ...secondById.keys()])).sort((a, b) =>
    a.localeCompare(b),
  );

  const changedIds: string[] = [];
  let hasRegressionOrDisappeared = false;
  let hasImproved = false;
  let allImprovedWereTemporary = true;

  for (const id of allIds) {
    const t1 = firstById.get(id);
    const t2 = secondById.get(id);

    if (t1 === undefined || t2 === undefined) {
      changedIds.push(id);
      if (t2 === undefined) {
        hasRegressionOrDisappeared = true;
      } else if (t2.status === 'passed') {
        hasImproved = true;
        allImprovedWereTemporary = false;
      }
      continue;
    }

    if (t1.status !== t2.status) {
      changedIds.push(id);
    }

    if (t1.status === 'passed' && t2.status !== 'passed') {
      hasRegressionOrDisappeared = true;
    } else if (t1.status !== 'passed' && t2.status === 'passed') {
      hasImproved = true;
      if (!isRetryableFlakyTest(t1)) {
        allImprovedWereTemporary = false;
      }
    }
  }

  return {
    retryIncomplete: false,
    flakyDetected: changedIds.length > 0,
    changedTestIds: changedIds.slice(0, MAX_STORED_CHANGED_TEST_IDS),
    changedTestIdsTotal: changedIds.length,
    hasRegressionOrDisappeared,
    hasImproved,
    allImprovedWereTemporary,
  };
}

/**
 * Select which attempt (0 or 1) to score.
 * - Unscorable retry: always keep the first attempt.
 * - Any regression (passed -> not passed) or disappeared test: pick lower score (first on tie).
 * - Otherwise, pick retry only if at least one test improved and every improved test had a
 *   temporary failure in attempt 1 (using `isRetryableFlakyTest`).
 * - Otherwise keep the first attempt.
 */
export function selectFlakyAttemptIndex(
  attempts: readonly RunnerResult[],
  config: ScoringConfig,
): number {
  if (attempts.length < 2) {
    return 0;
  }

  const comparison = compareAttemptsByTestId(attempts[0], attempts[1]);
  if (comparison.retryIncomplete) {
    return 0;
  }

  if (comparison.hasRegressionOrDisappeared) {
    const firstScore =
      scoreRun({ report: attempts[0].report, findings: attempts[0].findings }, config).categories
        .functional.score ?? 0;
    const secondScore =
      scoreRun({ report: attempts[1].report, findings: attempts[1].findings }, config).categories
        .functional.score ?? 0;
    return secondScore < firstScore ? 1 : 0;
  }

  if (comparison.hasImproved && comparison.allImprovedWereTemporary) {
    return 1;
  }

  return 0;
}

/**
 * Summarize a 2-attempt runner execution test-by-test by test id.
 * Sets `retryIncomplete: true` when the retry attempt is unscorable or missing a report.
 */
export function summarizeFlakyAttempts(
  attempts: readonly RunnerResult[],
): FlakyRetrySummary | undefined {
  if (attempts.length < 2) {
    return undefined;
  }

  const initial = countReportTests(attempts[0]);
  const comparison = compareAttemptsByTestId(attempts[0], attempts[1]);

  if (comparison.retryIncomplete) {
    return {
      flakyDetected: false,
      initialPassed: initial.passed,
      initialTotal: initial.total,
      retryPassed: 0,
      retryTotal: 0,
      retryIncomplete: true,
      changedTestIds: [],
    };
  }

  const retry = countReportTests(attempts[1]);
  return {
    flakyDetected: comparison.flakyDetected,
    initialPassed: initial.passed,
    initialTotal: initial.total,
    retryPassed: retry.passed,
    retryTotal: retry.total,
    changedTestIds: comparison.changedTestIds,
    ...(comparison.changedTestIdsTotal > comparison.changedTestIds.length
      ? { changedTestIdsTotal: comparison.changedTestIdsTotal }
      : {}),
  };
}
