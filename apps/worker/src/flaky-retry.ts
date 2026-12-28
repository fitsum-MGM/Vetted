import type { RunnerResult } from '@grader/runners';

export interface FlakyRetrySummary {
  flakyDetected: boolean;
  initialPassed: number;
  initialTotal: number;
  retryPassed: number;
  retryTotal: number;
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

/**
 * Summarize a 2-attempt runner execution, flagging `flakyDetected: true` when
 * the retry attempt passed more tests than the initial attempt.
 */
export function summarizeFlakyAttempts(
  attempts: readonly RunnerResult[],
): FlakyRetrySummary | undefined {
  if (attempts.length < 2) {
    return undefined;
  }

  const initial = countReportTests(attempts[0]);
  const retry = countReportTests(attempts[1]);

  return {
    flakyDetected: retry.passed > initial.passed,
    initialPassed: initial.passed,
    initialTotal: initial.total,
    retryPassed: retry.passed,
    retryTotal: retry.total,
  };
}
