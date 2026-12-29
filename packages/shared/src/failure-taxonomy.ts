export const FAILURE_REASONS = [
  'timed_out',
  'repo_too_large',
  'archive_rejected',
  'install_failed',
  'invalid_submission',
  'unknown_runner',
  'invalid_scoring_config',
  'image_missing',
  'invalid_report',
  'sandbox_error',
  'clone_failed',
  'github_api_error',
  'stale_run_recovered',
  'abandoned',
  'TransientHandlerError',
  'unscorable_runner_error',
  'unscorable_runner_timeout',
  'unscorable_harness_failed',
  'unscorable_harness_timeout',
  'unscorable_output_truncated',
  'unscorable_too_many_tests',
  'unscorable_out_of_memory',
  'unscorable_no_tests',
  'unscorable_no_report',
  'unknown_error',
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface FailureReasonInfo {
  reason: FailureReason;
  label: string;
  description: string;
  isInfrastructureError: boolean;
}

export const FAILURE_REASON_DESCRIPTIONS: Readonly<Record<FailureReason, FailureReasonInfo>> = {
  timed_out: {
    reason: 'timed_out',
    label: 'Timed Out',
    description: 'Evaluation exceeded the maximum allowed execution time.',
    isInfrastructureError: true,
  },
  repo_too_large: {
    reason: 'repo_too_large',
    label: 'Repository Too Large',
    description: 'The repository exceeds the maximum allowed size limit for automated grading.',
    isInfrastructureError: false,
  },
  archive_rejected: {
    reason: 'archive_rejected',
    label: 'Archive Rejected',
    description: 'The repository archive was rejected by extraction safety checks.',
    isInfrastructureError: false,
  },
  install_failed: {
    reason: 'install_failed',
    label: 'Dependency Install Failed',
    description: 'Installing project dependencies failed inside the sandbox.',
    isInfrastructureError: false,
  },
  invalid_submission: {
    reason: 'invalid_submission',
    label: 'Invalid Submission',
    description: 'Submission metadata or repository details failed validation.',
    isInfrastructureError: false,
  },
  unknown_runner: {
    reason: 'unknown_runner',
    label: 'Unknown Runner',
    description: 'No grading runner is registered for this challenge type.',
    isInfrastructureError: true,
  },
  invalid_scoring_config: {
    reason: 'invalid_scoring_config',
    label: 'Invalid Scoring Config',
    description: 'The challenge scoring configuration is invalid and could not be applied.',
    isInfrastructureError: true,
  },
  image_missing: {
    reason: 'image_missing',
    label: 'Runner Image Missing',
    description: 'The required sandbox container image is not available on the worker.',
    isInfrastructureError: true,
  },
  invalid_report: {
    reason: 'invalid_report',
    label: 'Invalid Test Report',
    description: 'The runner produced a report that failed validation or exceeded storage limits.',
    isInfrastructureError: true,
  },
  sandbox_error: {
    reason: 'sandbox_error',
    label: 'Sandbox Error',
    description: 'An infrastructure error occurred while running the grading sandbox.',
    isInfrastructureError: true,
  },
  clone_failed: {
    reason: 'clone_failed',
    label: 'Repository Fetch Failed',
    description: 'Fetching the submission repository from GitHub failed.',
    isInfrastructureError: true,
  },
  github_api_error: {
    reason: 'github_api_error',
    label: 'GitHub API Error',
    description: 'Communicating with the GitHub API failed after retries.',
    isInfrastructureError: true,
  },
  stale_run_recovered: {
    reason: 'stale_run_recovered',
    label: 'Stale Run Recovered',
    description: 'The previous grading run stalled and was recovered for retry.',
    isInfrastructureError: true,
  },
  abandoned: {
    reason: 'abandoned',
    label: 'Run Abandoned',
    description: 'The grading run stopped updating and was marked abandoned.',
    isInfrastructureError: true,
  },
  TransientHandlerError: {
    reason: 'TransientHandlerError',
    label: 'Transient Error',
    description: 'A temporary infrastructure error interrupted grading before completion.',
    isInfrastructureError: true,
  },
  unscorable_runner_error: {
    reason: 'unscorable_runner_error',
    label: 'Runner Error',
    description: 'The grading runner failed with an error before producing a scorable result.',
    isInfrastructureError: true,
  },
  unscorable_runner_timeout: {
    reason: 'unscorable_runner_timeout',
    label: 'Runner Timed Out',
    description: 'The grading runner exceeded its execution time limit.',
    isInfrastructureError: true,
  },
  unscorable_harness_failed: {
    reason: 'unscorable_harness_failed',
    label: 'Test Harness Failed',
    description:
      'The evaluation test harness exited with an error and could not grade the submission.',
    isInfrastructureError: true,
  },
  unscorable_harness_timeout: {
    reason: 'unscorable_harness_timeout',
    label: 'Test Harness Timed Out',
    description: 'The evaluation test harness exceeded its time limit before finishing.',
    isInfrastructureError: true,
  },
  unscorable_output_truncated: {
    reason: 'unscorable_output_truncated',
    label: 'Test Output Truncated',
    description: 'Test output exceeded the sandbox byte limit and the report was incomplete.',
    isInfrastructureError: false,
  },
  unscorable_too_many_tests: {
    reason: 'unscorable_too_many_tests',
    label: 'Too Many Tests',
    description: 'Test output exceeded the maximum of 200 tests and the report was incomplete.',
    isInfrastructureError: false,
  },
  unscorable_out_of_memory: {
    reason: 'unscorable_out_of_memory',
    label: 'Out of Memory',
    description: 'Building or running tests exceeded the sandbox memory limit.',
    isInfrastructureError: true,
  },
  unscorable_no_tests: {
    reason: 'unscorable_no_tests',
    label: 'No Tests Executed',
    description:
      'No official test suite was configured for this challenge or zero tests were reported.',
    isInfrastructureError: true,
  },
  unscorable_no_report: {
    reason: 'unscorable_no_report',
    label: 'Missing Test Report',
    description: 'The grading run finished without producing a test report.',
    isInfrastructureError: true,
  },
  unknown_error: {
    reason: 'unknown_error',
    label: 'Unexpected Error',
    description: 'An unexpected error prevented automated grading from completing.',
    isInfrastructureError: true,
  },
};

export function isFailureReason(value: unknown): value is FailureReason {
  return typeof value === 'string' && (FAILURE_REASONS as readonly string[]).includes(value);
}

/**
 * Return human-readable metadata for a failure_reason, falling back to `unknown_error`.
 */
export function describeFailureReason(reason: string | null | undefined): FailureReasonInfo {
  if (isFailureReason(reason)) {
    return FAILURE_REASON_DESCRIPTIONS[reason];
  }
  return FAILURE_REASON_DESCRIPTIONS.unknown_error;
}
