import type { RunnerResult } from '@grader/runners';
import { describe, expect, it } from 'vitest';
import { summarizeFlakyAttempts } from './flaky-retry.js';

function makeRunnerResult(passedCount: number, totalCount: number): RunnerResult {
  const tests = Array.from({ length: totalCount }, (_, i) => ({
    id: `test-${i + 1}`,
    requirement: 'GO-TEST',
    level: 'required' as const,
    status: i < passedCount ? ('passed' as const) : ('failed' as const),
    durationMs: 10,
  }));

  return {
    outcome: 'completed',
    report: {
      schemaVersion: 1,
      harness: { id: 'go-api', version: '1.0.0' },
      port: null,
      serverReady: true,
      readyMs: null,
      tests,
    },
    findings: [],
  };
}

describe('summarizeFlakyAttempts', () => {
  it('returns undefined when there is only one attempt', () => {
    expect(summarizeFlakyAttempts([makeRunnerResult(4, 4)])).toBeUndefined();
  });

  it('summarizes 2-attempt RunnerResults with changedTestIds for persistence and PR feedback', () => {
    const summary = summarizeFlakyAttempts([makeRunnerResult(1, 4), makeRunnerResult(4, 4)]);
    expect(summary).toEqual({
      flakyDetected: true,
      initialPassed: 1,
      initialTotal: 4,
      retryPassed: 4,
      retryTotal: 4,
      changedTestIds: ['test-2', 'test-3', 'test-4'],
    });
  });

  it('sets flakyDetected false when every test has the same status on retry', () => {
    const summary = summarizeFlakyAttempts([makeRunnerResult(2, 4), makeRunnerResult(2, 4)]);
    expect(summary).toEqual({
      flakyDetected: false,
      initialPassed: 2,
      initialTotal: 4,
      retryPassed: 2,
      retryTotal: 4,
      changedTestIds: [],
    });
  });
});
