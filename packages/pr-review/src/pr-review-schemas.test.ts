import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ArtifactRefSchema,
  AttemptSummarySchema,
  AttemptTestsSchema,
  ComparisonListSchema,
  ConfigSourceSchema,
  EvaluationSummarySchema,
  EvidencePointerSchema,
  FindingSchema,
  PR_REVIEW_LIMITS,
  PrReviewValidationError,
  SummaryCountsSchema,
  TestComparisonSchema,
  TestResultSchema,
  escapedJsonBytes,
  sanitizeAndTruncatePrReviewText,
  sanitizePrReviewText,
  truncateToEscapedJsonBytes,
  validateArtifactPayload,
  validatePrReviewFindingInput,
} from './index.js';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function rejects(schema: z.ZodType, value: unknown): void {
  expect(schema.safeParse(value).success).toBe(false);
}

function accepts(schema: z.ZodType, value: unknown): void {
  expect(schema.safeParse(value).success).toBe(true);
}

function failsWithMessage(schema: z.ZodType, value: unknown, fragment: string): void {
  const result = schema.safeParse(value);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.map((issue) => issue.message).join('\n')).toContain(fragment);
  }
}

function zeroCounts() {
  return {
    new_failure: 0,
    already_failing: 0,
    fixed: 0,
    unchanged_pass: 0,
    added: 0,
    removed: 0,
    flaky: 0,
    inconclusive: 0,
    infrastructure_error: 0,
  };
}

function baseConfigSource() {
  return {
    ref: 'base',
    sha: 'a'.repeat(40),
    path: '.vetted/review.yml',
    sha256: '0'.repeat(64),
  };
}

function baseArtifactRef() {
  return {
    kind: 'attempt_tests',
    id: 'aaaaaaaa-1111-4111-8111-111111111111',
    sha256: '1'.repeat(64),
    bytes: 620,
  };
}

function baseEvidencePointer() {
  return {
    kind: 'file_line',
    sha: 'b'.repeat(40),
    path: 'test/a.test.js',
    pathTruncated: false,
    startLine: 1,
    endLine: 5,
    commandId: null,
    exitCode: null,
    testId: null,
    excerpt: null,
    excerptTruncated: false,
  };
}

function baseTestResult() {
  return {
    id: 'test-a-0123456789ab',
    suite: 'test/a.test.js',
    suiteTruncated: false,
    name: 'test a',
    nameTruncated: false,
    status: 'passed',
    durationMs: 12,
    failureCode: null,
    summary: null,
    summaryTruncated: false,
    evidence: null,
    provenance: 'reported_by_pr_run',
  };
}

function baseAttemptSummary() {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    target: 'base',
    commitSha: 'a'.repeat(40),
    attemptNumber: 1,
    commandId: 'unit-tests',
    runner: 'node-test',
    status: 'completed',
    ignoredForReduction: false,
    exitCode: 0,
    durationMs: 4200,
    outputBytes: 1280,
    outputTruncated: false,
    testsLimitExceeded: false,
    duplicateTestIds: false,
    duplicateTestCount: 0,
    testsCount: 1,
    testsRef: baseArtifactRef(),
    logTailRef: null,
    incompleteReason: null,
    startedAt: '2026-12-29T10:00:00Z',
    finishedAt: '2026-12-29T10:00:04Z',
  };
}

function baseTestComparison() {
  return {
    testId: 'test-a-0123456789ab',
    suite: 'test/a.test.js',
    suiteTruncated: false,
    name: 'test a',
    nameTruncated: false,
    baseState: 'passed',
    headState: 'passed',
    class: 'unchanged_pass',
    testFileChanged: 'no',
    provenance: 'reported_by_pr_run',
  };
}

function baseFinding() {
  return {
    id: 'f-cd211354672b',
    category: 'test_regression',
    severity: 'high',
    ruleId: 'test.new_failure',
    title: 'Tests transitioned to failing on head',
    titleTruncated: false,
    message: 'One test failed on head.',
    messageTruncated: false,
    totalCount: 1,
    evidenceTruncated: false,
    provenance: 'reported_by_pr_run',
    evidence: [baseEvidencePointer()],
  };
}

function baseAttemptTests() {
  return {
    schemaVersion: 1,
    attemptId: '33333333-3333-4333-8333-333333333333',
    tests: [baseTestResult()],
  };
}

function baseComparisonList() {
  return {
    schemaVersion: 1,
    evaluationId: '11111111-1111-4111-8111-111111111111',
    comparisons: [baseTestComparison()],
  };
}

function baseEvaluationSummary() {
  return {
    schemaVersion: 1,
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    prNumber: 42,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    source: 'sandbox',
    externalRunId: null,
    provenance: 'reported_by_pr_run',
    configSource: baseConfigSource(),
    status: 'completed',
    incompleteReason: null,
    unconfirmedChange: false,
    testFilesChanged: false,
    changedTestFiles: [],
    changedTestFilesTotal: 0,
    changedTestFilesTruncated: false,
    baseAttempts: [baseAttemptSummary()],
    headAttempts: [
      {
        ...baseAttemptSummary(),
        id: '44444444-4444-4444-8444-444444444444',
        target: 'head',
        commitSha: 'b'.repeat(40),
      },
    ],
    comparisonsRef: {
      kind: 'comparison_list',
      id: 'cccccccc-1111-4111-8111-111111111111',
      sha256: '5'.repeat(64),
      bytes: 380,
    },
    comparisonsCount: 1,
    findings: [],
    findingsLimitExceeded: false,
    summaryCounts: { ...zeroCounts(), unchanged_pass: 1 },
    totalDurationMs: 17300,
    createdAt: '2026-12-29T10:00:00Z',
    completedAt: '2026-12-29T10:00:19Z',
  };
}

const NODE_SUMMARY = {
  schemaVersion: 1,
  id: '11111111-1111-4111-8111-111111111111',
  projectId: '22222222-2222-4222-8222-222222222222',
  prNumber: 42,
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  source: 'sandbox',
  externalRunId: null,
  provenance: 'reported_by_pr_run',
  configSource: {
    ref: 'base',
    sha: 'a'.repeat(40),
    path: '.vetted/review.yml',
    sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  },
  status: 'completed',
  incompleteReason: null,
  unconfirmedChange: false,
  testFilesChanged: true,
  changedTestFiles: ['test/person.test.js'],
  changedTestFilesTotal: 1,
  changedTestFilesTruncated: false,
  baseAttempts: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      target: 'base',
      commitSha: 'a'.repeat(40),
      attemptNumber: 1,
      commandId: 'unit-tests',
      runner: 'node-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 0,
      durationMs: 4200,
      outputBytes: 1280,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'aaaaaaaa-1111-4111-8111-111111111111',
        sha256: '1'.repeat(64),
        bytes: 620,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:00:00Z',
      finishedAt: '2026-12-29T10:00:04Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333334',
      target: 'base',
      commitSha: 'a'.repeat(40),
      attemptNumber: 2,
      commandId: 'unit-tests',
      runner: 'node-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 0,
      durationMs: 4110,
      outputBytes: 1280,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'aaaaaaaa-1111-4111-8111-111111111112',
        sha256: '2'.repeat(64),
        bytes: 620,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:00:10Z',
      finishedAt: '2026-12-29T10:00:14Z',
    },
  ],
  headAttempts: [
    {
      id: '44444444-4444-4444-8444-444444444444',
      target: 'head',
      commitSha: 'b'.repeat(40),
      attemptNumber: 1,
      commandId: 'unit-tests',
      runner: 'node-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 1,
      durationMs: 4510,
      outputBytes: 1940,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'bbbbbbbb-1111-4111-8111-111111111111',
        sha256: '3'.repeat(64),
        bytes: 685,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:00:05Z',
      finishedAt: '2026-12-29T10:00:10Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444445',
      target: 'head',
      commitSha: 'b'.repeat(40),
      attemptNumber: 2,
      commandId: 'unit-tests',
      runner: 'node-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 1,
      durationMs: 4480,
      outputBytes: 1940,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'bbbbbbbb-1111-4111-8111-111111111112',
        sha256: '4'.repeat(64),
        bytes: 685,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:00:15Z',
      finishedAt: '2026-12-29T10:00:19Z',
    },
  ],
  comparisonsRef: {
    kind: 'comparison_list',
    id: 'cccccccc-1111-4111-8111-111111111111',
    sha256: '5'.repeat(64),
    bytes: 380,
  },
  comparisonsCount: 1,
  findings: [
    {
      id: 'f-cd211354672b',
      category: 'test_regression',
      severity: 'high',
      ruleId: 'test.new_failure',
      title: 'Tests transitioned to failing on head',
      titleTruncated: false,
      message:
        'Reported by the PR run: 1 test failed on head after passing on base across 2 attempts per side.',
      messageTruncated: false,
      totalCount: 1,
      evidenceTruncated: false,
      provenance: 'reported_by_pr_run',
      evidence: [
        {
          kind: 'test_id',
          sha: 'b'.repeat(40),
          path: 'test/person.test.js',
          pathTruncated: false,
          startLine: 18,
          endLine: 28,
          commandId: 'unit-tests',
          exitCode: 1,
          testId: 'create-person-rejects-missing-name-2eff81fc726f',
          excerpt: 'Expected HTTP status 400, received 201',
          excerptTruncated: false,
        },
      ],
    },
    {
      id: 'f-aa25fa7048c8',
      category: 'test_modified',
      severity: 'info',
      ruleId: 'diff.tests_modified',
      title: 'Pull request modified test files',
      titleTruncated: false,
      message: 'The PR diff changed 1 test file relative to the base commit.',
      messageTruncated: false,
      totalCount: 1,
      evidenceTruncated: false,
      provenance: 'diff_analysis',
      evidence: [
        {
          kind: 'diff_path',
          sha: 'b'.repeat(40),
          path: 'test/person.test.js',
          pathTruncated: false,
          startLine: null,
          endLine: null,
          commandId: null,
          exitCode: null,
          testId: null,
          excerpt: null,
          excerptTruncated: false,
        },
      ],
    },
  ],
  findingsLimitExceeded: false,
  summaryCounts: { ...zeroCounts(), new_failure: 1 },
  totalDurationMs: 17300,
  createdAt: '2026-12-29T10:00:00Z',
  completedAt: '2026-12-29T10:00:19Z',
};

const NODE_ATTEMPT_TESTS = {
  schemaVersion: 1,
  attemptId: '44444444-4444-4444-8444-444444444444',
  tests: [
    {
      id: 'create-person-rejects-missing-name-2eff81fc726f',
      suite: 'test/person.test.js',
      suiteTruncated: false,
      name: 'create person > rejects missing name',
      nameTruncated: false,
      status: 'failed',
      durationMs: 19,
      failureCode: 'assertion',
      summary: 'Expected HTTP status 400, received 201',
      summaryTruncated: false,
      evidence: {
        kind: 'file_line',
        sha: 'b'.repeat(40),
        path: 'test/person.test.js',
        pathTruncated: false,
        startLine: 18,
        endLine: 28,
        commandId: null,
        exitCode: null,
        testId: null,
        excerpt: null,
        excerptTruncated: false,
      },
      provenance: 'reported_by_pr_run',
    },
  ],
};

const NODE_COMPARISON_LIST = {
  schemaVersion: 1,
  evaluationId: '11111111-1111-4111-8111-111111111111',
  comparisons: [
    {
      testId: 'create-person-rejects-missing-name-2eff81fc726f',
      suite: 'test/person.test.js',
      suiteTruncated: false,
      name: 'create person > rejects missing name',
      nameTruncated: false,
      baseState: 'passed',
      headState: 'failed',
      class: 'new_failure',
      testFileChanged: 'yes',
      provenance: 'reported_by_pr_run',
    },
  ],
};

const GO_SUMMARY = {
  schemaVersion: 1,
  id: '55555555-5555-4555-8555-555555555555',
  projectId: '66666666-6666-4666-8666-666666666666',
  prNumber: 17,
  baseSha: 'c'.repeat(40),
  headSha: 'd'.repeat(40),
  source: 'sandbox',
  externalRunId: null,
  provenance: 'reported_by_pr_run',
  configSource: {
    ref: 'base',
    sha: 'c'.repeat(40),
    path: '.vetted/review.yml',
    sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  },
  status: 'completed',
  incompleteReason: null,
  unconfirmedChange: false,
  testFilesChanged: false,
  changedTestFiles: [],
  changedTestFilesTotal: 0,
  changedTestFilesTruncated: false,
  baseAttempts: [
    {
      id: '77777777-7777-4777-8777-777777777777',
      target: 'base',
      commitSha: 'c'.repeat(40),
      attemptNumber: 1,
      commandId: 'go-unit',
      runner: 'go-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 0,
      durationMs: 11200,
      outputBytes: 2150,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'dddddddd-1111-4111-8111-111111111111',
        sha256: '6'.repeat(64),
        bytes: 330,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:10:00Z',
      finishedAt: '2026-12-29T10:10:11Z',
    },
  ],
  headAttempts: [
    {
      id: '88888888-8888-4888-8888-888888888888',
      target: 'head',
      commitSha: 'd'.repeat(40),
      attemptNumber: 1,
      commandId: 'go-unit',
      runner: 'go-test',
      status: 'completed',
      ignoredForReduction: false,
      exitCode: 0,
      durationMs: 10940,
      outputBytes: 2080,
      outputTruncated: false,
      testsLimitExceeded: false,
      duplicateTestIds: false,
      duplicateTestCount: 0,
      testsCount: 1,
      testsRef: {
        kind: 'attempt_tests',
        id: 'eeeeeeee-1111-4111-8111-111111111111',
        sha256: '7'.repeat(64),
        bytes: 330,
      },
      logTailRef: null,
      incompleteReason: null,
      startedAt: '2026-12-29T10:10:12Z',
      finishedAt: '2026-12-29T10:10:23Z',
    },
  ],
  comparisonsRef: {
    kind: 'comparison_list',
    id: 'ffffffff-1111-4111-8111-111111111111',
    sha256: '8'.repeat(64),
    bytes: 336,
  },
  comparisonsCount: 1,
  findings: [],
  findingsLimitExceeded: false,
  summaryCounts: { ...zeroCounts(), unchanged_pass: 1 },
  totalDurationMs: 22140,
  createdAt: '2026-12-29T10:10:00Z',
  completedAt: '2026-12-29T10:10:23Z',
};

const GO_ATTEMPT_TESTS = {
  schemaVersion: 1,
  attemptId: '88888888-8888-4888-8888-888888888888',
  tests: [
    {
      id: 'testcreatetask-invalid-age-dd8405cd95f7',
      suite: 'example.com/tasksapi',
      suiteTruncated: false,
      name: 'TestCreateTask/invalid_age',
      nameTruncated: false,
      status: 'passed',
      durationMs: 11,
      failureCode: null,
      summary: null,
      summaryTruncated: false,
      evidence: null,
      provenance: 'reported_by_pr_run',
    },
  ],
};

const GO_COMPARISON_LIST = {
  schemaVersion: 1,
  evaluationId: '55555555-5555-4555-8555-555555555555',
  comparisons: [
    {
      testId: 'testcreatetask-invalid-age-dd8405cd95f7',
      suite: 'example.com/tasksapi',
      suiteTruncated: false,
      name: 'TestCreateTask/invalid_age',
      nameTruncated: false,
      baseState: 'passed',
      headState: 'passed',
      class: 'unchanged_pass',
      testFileChanged: 'no',
      provenance: 'reported_by_pr_run',
    },
  ],
};

describe('ADR-016 strict schemas', () => {
  it('accepts the exact Node and Go example records from ADR-016 section 1.6', () => {
    expect(EvaluationSummarySchema.parse(NODE_SUMMARY)).toEqual(NODE_SUMMARY);
    expect(AttemptTestsSchema.parse(NODE_ATTEMPT_TESTS)).toEqual(NODE_ATTEMPT_TESTS);
    expect(ComparisonListSchema.parse(NODE_COMPARISON_LIST)).toEqual(NODE_COMPARISON_LIST);

    expect(EvaluationSummarySchema.parse(GO_SUMMARY)).toEqual(GO_SUMMARY);
    expect(AttemptTestsSchema.parse(GO_ATTEMPT_TESTS)).toEqual(GO_ATTEMPT_TESTS);
    expect(ComparisonListSchema.parse(GO_COMPARISON_LIST)).toEqual(GO_COMPARISON_LIST);
  });

  it('rejects unknown keys on every record schema', () => {
    const cases: Array<[z.ZodType, Record<string, unknown>]> = [
      [ConfigSourceSchema, baseConfigSource()],
      [ArtifactRefSchema, baseArtifactRef()],
      [EvidencePointerSchema, baseEvidencePointer()],
      [TestResultSchema, baseTestResult()],
      [AttemptTestsSchema, baseAttemptTests()],
      [FindingSchema, baseFinding()],
      [AttemptSummarySchema, baseAttemptSummary()],
      [TestComparisonSchema, baseTestComparison()],
      [ComparisonListSchema, baseComparisonList()],
      [EvaluationSummarySchema, baseEvaluationSummary()],
    ];

    for (const [schema, value] of cases) {
      accepts(schema, value);
      rejects(schema, { ...value, unexpected: true });
    }
  });

  it('rejects wrong schema versions and malformed record types', () => {
    rejects(AttemptTestsSchema, { ...baseAttemptTests(), schemaVersion: 2 });
    rejects(ComparisonListSchema, { ...baseComparisonList(), schemaVersion: 2 });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), schemaVersion: 2 });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), prNumber: 0 });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), prNumber: 1.5 });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), prNumber: Number.NaN });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), prNumber: Infinity });
    rejects(TestResultSchema, { ...baseTestResult(), durationMs: Number.NaN });
    rejects(TestResultSchema, { ...baseTestResult(), status: 'unknown' });
    rejects(SummaryCountsSchema, { ...zeroCounts(), extra: 0 });
    rejects(SummaryCountsSchema, { ...zeroCounts(), new_failure: -1 });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      startedAt: '2026-02-30T10:00:00Z',
      finishedAt: '2026-02-30T10:00:04Z',
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      startedAt: '2026-12-29T10:00:00.123Z',
      finishedAt: '2026-12-29T10:00:04.500Z',
    });
  });

  it('requires lowercase UUID v4 for all UUID v4 fields but not Finding.id', () => {
    const nonV4 = '11111111-1111-1111-1111-111111111111';
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), id: nonV4 });
    rejects(EvaluationSummarySchema, { ...baseEvaluationSummary(), projectId: nonV4 });
    rejects(ArtifactRefSchema, { ...baseArtifactRef(), id: nonV4 });
    rejects(AttemptSummarySchema, { ...baseAttemptSummary(), id: nonV4 });
    rejects(AttemptTestsSchema, { ...baseAttemptTests(), attemptId: nonV4 });
    rejects(ComparisonListSchema, { ...baseComparisonList(), evaluationId: nonV4 });
    rejects(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      id: 'AAAAAAAA-1111-4111-8111-111111111111',
    });

    accepts(FindingSchema, {
      ...baseFinding(),
      id: 'finding-1',
      category: 'static_analysis',
      ruleId: 'lint.no-eval',
    });
  });

  it('enforces ConfigSource values and safe paths', () => {
    accepts(ConfigSourceSchema, baseConfigSource());
    rejects(ConfigSourceSchema, { ...baseConfigSource(), ref: 'head' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), sha: 'A'.repeat(40) });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), sha256: '0'.repeat(63) });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: '' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: '/etc/passwd' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: 'C:/windows/review.yml' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: 'a\\b' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: '../secret' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: 'a/../b' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: 'a/./b' });
    rejects(ConfigSourceSchema, { ...baseConfigSource(), path: 'a//b' });
    for (const unsafePath of [
      'https://example.com/a',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'mailto:user@example.com',
      'file:/etc/passwd',
    ]) {
      rejects(ConfigSourceSchema, { ...baseConfigSource(), path: unsafePath });
    }
    rejects(TestResultSchema, { ...baseTestResult(), suite: 'javascript:alert(1)' });
  });

  it('measures escaped JSON bytes and truncates on whole code-point boundaries', () => {
    expect(escapedJsonBytes('abc')).toBe(3);
    expect(escapedJsonBytes('é')).toBe(2);
    expect(escapedJsonBytes('😀')).toBe(4);
    expect(escapedJsonBytes('"\\\n')).toBe(6);

    expect(truncateToEscapedJsonBytes('a'.repeat(120), 120)).toEqual({
      value: 'a'.repeat(120),
      truncated: false,
    });
    expect(truncateToEscapedJsonBytes('a'.repeat(121), 120)).toEqual({
      value: 'a'.repeat(120),
      truncated: true,
    });

    expect(truncateToEscapedJsonBytes('😀', 4)).toEqual({ value: '😀', truncated: false });
    expect(truncateToEscapedJsonBytes('😀', 3)).toEqual({ value: '', truncated: true });
    expect(truncateToEscapedJsonBytes('😀😀', 7)).toEqual({ value: '😀', truncated: true });
    expect(truncateToEscapedJsonBytes('éé', 3)).toEqual({ value: 'é', truncated: true });

    const quoteAndSlash = sanitizeAndTruncatePrReviewText('"\\\n', {
      maxEscapedBytes: 3,
      allowNewlines: true,
    });
    expect(quoteAndSlash).toEqual({ value: '"', truncated: true });

    const newlineBoundary = sanitizeAndTruncatePrReviewText('\n\n', {
      maxEscapedBytes: 4,
      allowNewlines: true,
    });
    expect(newlineBoundary).toEqual({ value: '\n\n', truncated: false });
  });

  it('enforces escaped JSON byte limits, including raw strings under the cap', () => {
    const nameAtLimit = 'a'.repeat(PR_REVIEW_LIMITS.maxNameBytes);
    accepts(TestResultSchema, { ...baseTestResult(), name: nameAtLimit });
    rejects(TestResultSchema, { ...baseTestResult(), name: `${nameAtLimit}a` });

    const quotedTitleAtLimit = '"'.repeat(PR_REVIEW_LIMITS.maxTitleBytes / 2);
    expectsTitle(quotedTitleAtLimit, true);
    expectsTitle(`${quotedTitleAtLimit}"`, false);

    const rawUnderCapQuotes = '"'.repeat(80);
    expect(rawUnderCapQuotes.length).toBeLessThan(PR_REVIEW_LIMITS.maxTitleBytes);
    expectsTitle(rawUnderCapQuotes, false);

    const backslashesAtLimit = '\\'.repeat(PR_REVIEW_LIMITS.maxTitleBytes / 2);
    expectsTitle(backslashesAtLimit, true);
    const rawUnderCapBackslashes = '\\'.repeat(PR_REVIEW_LIMITS.maxTitleBytes / 2 + 1);
    expect(rawUnderCapBackslashes.length).toBeLessThan(PR_REVIEW_LIMITS.maxTitleBytes);
    expectsTitle(rawUnderCapBackslashes, false);

    const escapedMessageAtLimit = '\n'.repeat(PR_REVIEW_LIMITS.maxMessageBytes / 2);
    accepts(FindingSchema, { ...baseFinding(), message: escapedMessageAtLimit });
    rejects(FindingSchema, { ...baseFinding(), message: `${escapedMessageAtLimit}\n` });

    const rawUnderCapNewlines = '\n'.repeat(600);
    expect(rawUnderCapNewlines.length).toBeLessThan(PR_REVIEW_LIMITS.maxMessageBytes);
    rejects(FindingSchema, { ...baseFinding(), message: rawUnderCapNewlines });

    const excerptAtLimit = '😀'.repeat(PR_REVIEW_LIMITS.maxExcerptBytes / 4);
    accepts(EvidencePointerSchema, { ...baseEvidencePointer(), excerpt: excerptAtLimit });
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), excerpt: `${excerptAtLimit}😀` });
  });

  it('rejects control, ANSI, bidi, BOM, and joiner characters and sanitizes them away', () => {
    const invalidSamples = [
      'a\0b',
      'a\x07b',
      'a\x7fb',
      'a\x85b',
      '\u001b[31mred\u001b[0m',
      '\u001b]8;;https://evil.example\u001b\\click\u001b]8;;\u001b\\',
      'rtl\u202Etext',
      'bom\uFEFFtext',
      'zero\u200Bwidth',
      'family 👨‍👩‍👧‍👦',
    ];

    for (const sample of invalidSamples) {
      rejects(TestResultSchema, { ...baseTestResult(), name: sample });
      rejects(FindingSchema, { ...baseFinding(), title: sample });
      const sanitized = sanitizePrReviewText(sample, { allowNewlines: false });
      accepts(TestResultSchema, { ...baseTestResult(), name: sanitized === '' ? 'ok' : sanitized });
    }

    rejects(FindingSchema, { ...baseFinding(), title: 'line1\nline2' });
    rejects(FindingSchema, { ...baseFinding(), title: 'tab\there' });
    accepts(FindingSchema, { ...baseFinding(), message: 'line1\nline2\ttab' });
    rejects(FindingSchema, { ...baseFinding(), message: 'line1\rline2' });

    const sanitized = sanitizePrReviewText('e\u0301 \u001b[31m👩‍💻\u001b[0m\0\r\ntext\u202E', {
      allowNewlines: true,
    });
    expect(sanitized).toBe('é 👩💻\ntext');
    expect(sanitized).not.toContain('\u200D');
    expect(sanitizedPrReviewTextIsValid(sanitized)).toBe(true);
  });

  it('enforces evidence discriminator and value rules', () => {
    accepts(EvidencePointerSchema, baseEvidencePointer());
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), kind: 'file_line', path: null });
    rejects(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      kind: 'diff_path',
      path: undefined,
    });
    rejects(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      kind: 'command_exit',
      path: null,
      commandId: null,
    });
    accepts(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      kind: 'command_exit',
      path: null,
      commandId: 'unit-tests',
    });
    rejects(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      kind: 'test_id',
      path: null,
      testId: null,
    });
    accepts(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      kind: 'test_id',
      path: null,
      testId: 'test-a-0123456789ab',
    });
    rejects(EvidencePointerSchema, {
      ...baseEvidencePointer(),
      startLine: 5,
      endLine: 4,
    });
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), startLine: 0 });
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), exitCode: 256 });
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), kind: 'other' });
    rejects(EvidencePointerSchema, { ...baseEvidencePointer(), sha: 'B'.repeat(40) });
  });

  it('enforces finding evidence counts, truncation, totalCount, and aggregated IDs', () => {
    accepts(FindingSchema, baseFinding());
    rejects(FindingSchema, { ...baseFinding(), evidence: [] });
    rejects(FindingSchema, {
      ...baseFinding(),
      evidence: Array.from({ length: 6 }, () => baseEvidencePointer()),
      totalCount: 6,
      evidenceTruncated: true,
    });
    rejects(FindingSchema, { ...baseFinding(), totalCount: 0, evidenceTruncated: false });
    rejects(FindingSchema, {
      ...baseFinding(),
      evidence: [baseEvidencePointer(), baseEvidencePointer()],
      totalCount: 1,
      evidenceTruncated: false,
    });
    rejects(FindingSchema, { ...baseFinding(), totalCount: 2, evidenceTruncated: false });
    rejects(FindingSchema, { ...baseFinding(), totalCount: 1, evidenceTruncated: true });
    accepts(FindingSchema, {
      ...baseFinding(),
      evidence: [baseEvidencePointer()],
      totalCount: 2,
      evidenceTruncated: true,
    });

    rejects(FindingSchema, { ...baseFinding(), id: 'f-000000000000' });
    rejects(FindingSchema, { ...baseFinding(), category: 'runtime' });
    accepts(FindingSchema, {
      ...baseFinding(),
      id: 'f-aa25fa7048c8',
      category: 'test_modified',
      severity: 'info',
      ruleId: 'diff.tests_modified',
    });
    rejects(FindingSchema, {
      ...baseFinding(),
      id: 'f-000000000000',
      category: 'test_modified',
      severity: 'info',
      ruleId: 'diff.tests_modified',
    });
    accepts(FindingSchema, {
      ...baseFinding(),
      id: 'any-valid-finding-id',
      category: 'static_analysis',
      ruleId: 'lint.no-eval',
    });
    rejects(FindingSchema, {
      ...baseFinding(),
      id: 'INVALID ID',
      category: 'static_analysis',
      ruleId: 'lint.no-eval',
    });
  });

  it('requires category for aggregated legacy findings and enforces their IDs', () => {
    const base = {
      findingKey: 'f-cd211354672b',
      ruleId: 'test.new_failure',
      title: 'Regression',
      titleTruncated: false,
      message: 'One test failed.',
      messageTruncated: false,
      totalCount: 1,
      evidenceTruncated: false,
      provenance: 'reported_by_pr_run' as const,
      evidence: [baseEvidencePointer()],
    };
    expect(() => validatePrReviewFindingInput(base)).toThrow(PrReviewValidationError);
    expect(validatePrReviewFindingInput({ ...base, category: 'test_regression' })).toHaveLength(1);
    expect(() =>
      validatePrReviewFindingInput({
        ...base,
        category: 'test_regression',
        findingKey: 'f-000000000000',
      }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validatePrReviewFindingInput({
        ...base,
        ruleId: 'diff.tests_modified',
        findingKey: 'f-cd211354672b',
      }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validatePrReviewFindingInput({
        ...base,
        ruleId: 'diff.tests_modified',
        category: 'test_modified',
        findingKey: 'f-cd211354672b',
      }),
    ).toThrow(PrReviewValidationError);
  });

  it('enforces incompleteReason presence on EvaluationSummary and AttemptSummary', () => {
    rejects(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'incomplete',
      incompleteReason: null,
    });
    rejects(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'completed',
      incompleteReason: 'invalid_report',
    });
    accepts(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'incomplete',
      incompleteReason: 'invalid_report',
    });

    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'incomplete',
      incompleteReason: null,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'completed',
      incompleteReason: 'invalid_report',
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'incomplete',
      incompleteReason: 'invalid_report',
    });
  });

  it('rules out completed status when evaluation or attempt limits were exceeded', () => {
    rejects(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'completed',
      findingsLimitExceeded: true,
    });
    accepts(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'incomplete',
      incompleteReason: 'findings_limit_exceeded',
      findingsLimitExceeded: true,
    });
    accepts(EvaluationSummarySchema, {
      ...baseEvaluationSummary(),
      status: 'infrastructure_error',
      findingsLimitExceeded: true,
    });

    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'completed',
      outputTruncated: true,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'completed',
      testsLimitExceeded: true,
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      status: 'oom_killed',
      outputTruncated: true,
      testsLimitExceeded: true,
    });
  });

  it('enforces attempt invariants for duplicates, references, timestamps, and reductions', () => {
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      duplicateTestIds: false,
      duplicateTestCount: 1,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      duplicateTestIds: true,
      duplicateTestCount: 0,
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      duplicateTestIds: true,
      duplicateTestCount: 2,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      ignoredForReduction: true,
      status: 'completed',
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      ignoredForReduction: true,
      status: 'infra_error',
      exitCode: null,
      testsCount: 0,
      testsRef: null,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      testsCount: 0,
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      testsCount: 0,
      testsRef: null,
      logTailRef: baseArtifactRef(),
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      logTailRef: { ...baseArtifactRef(), kind: 'comparison_list' },
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      testsRef: { ...baseArtifactRef(), kind: 'attempt_log_tail' },
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      startedAt: '2026-12-29T10:00:05Z',
      finishedAt: '2026-12-29T10:00:04Z',
    });
    rejects(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      startedAt: '2026-12-29 10:00:00',
    });
    accepts(AttemptSummarySchema, {
      ...baseAttemptSummary(),
      logTailRef: {
        ...baseArtifactRef(),
        kind: 'attempt_log_tail',
        bytes: PR_REVIEW_LIMITS.maxLogTailBytes,
      },
    });
  });

  it('enforces evaluation attempt target, commitSha, and array length rules', () => {
    const base = baseEvaluationSummary();
    rejects(EvaluationSummarySchema, {
      ...base,
      baseAttempts: base.baseAttempts.map((attempt) => ({ ...attempt, target: 'head' })),
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      baseAttempts: base.baseAttempts.map((attempt) => ({ ...attempt, commitSha: 'b'.repeat(40) })),
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      headAttempts: base.headAttempts.map((attempt) => ({ ...attempt, target: 'base' })),
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      headAttempts: base.headAttempts.map((attempt) => ({ ...attempt, commitSha: 'a'.repeat(40) })),
    });

    rejects(EvaluationSummarySchema, {
      ...base,
      baseAttempts: [],
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      headAttempts: [],
    });
    accepts(EvaluationSummarySchema, {
      ...base,
      status: 'infrastructure_error',
      baseAttempts: [],
      headAttempts: [],
    });

    const twoBaseAttempts = [
      baseAttemptSummary(),
      {
        ...baseAttemptSummary(),
        id: '33333333-3333-4333-8333-333333333334',
        attemptNumber: 2,
        exitCode: 1,
      },
    ];
    accepts(EvaluationSummarySchema, { ...base, baseAttempts: twoBaseAttempts });
    rejects(EvaluationSummarySchema, {
      ...base,
      baseAttempts: [
        ...twoBaseAttempts,
        {
          ...baseAttemptSummary(),
          id: '33333333-3333-4333-8333-333333333335',
          attemptNumber: 2,
        },
      ],
    });
    const twoHeadAttempts = [
      ...base.headAttempts,
      {
        ...base.headAttempts[0],
        id: '44444444-4444-4444-8444-444444444445',
        attemptNumber: 2,
        exitCode: 1,
      },
    ];
    accepts(EvaluationSummarySchema, { ...base, headAttempts: twoHeadAttempts });
    rejects(EvaluationSummarySchema, {
      ...base,
      headAttempts: [
        ...twoHeadAttempts,
        {
          ...base.headAttempts[0],
          id: '44444444-4444-4444-8444-444444444446',
          attemptNumber: 2,
        },
      ],
    });
  });

  it('enforces summaryCounts keys, total, comparisonsRef, changed files, and evidence SHA rules', () => {
    const base = baseEvaluationSummary();

    const missingClass = clone(base.summaryCounts) as Record<string, unknown>;
    delete missingClass.new_failure;
    rejects(EvaluationSummarySchema, { ...base, summaryCounts: missingClass });
    rejects(EvaluationSummarySchema, {
      ...base,
      summaryCounts: { ...base.summaryCounts, extra: 0 },
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      summaryCounts: { ...base.summaryCounts, unchanged_pass: 0 },
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      comparisonsCount: 0,
      summaryCounts: zeroCounts(),
    });

    rejects(EvaluationSummarySchema, {
      ...base,
      comparisonsCount: 0,
      summaryCounts: zeroCounts(),
      comparisonsRef: base.comparisonsRef,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      comparisonsRef: null,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      comparisonsRef: { ...base.comparisonsRef, kind: 'attempt_tests' },
    });

    accepts(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js'],
      changedTestFilesTotal: 1,
      changedTestFilesTruncated: false,
    });
    accepts(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js'],
      changedTestFilesTotal: 2,
      changedTestFilesTruncated: true,
    });
    accepts(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js', 'test/b.test.js'],
      changedTestFilesTotal: 2,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/b.test.js', 'test/a.test.js'],
      changedTestFilesTotal: 2,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js', 'test/a.test.js'],
      changedTestFilesTotal: 2,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js'],
      changedTestFilesTotal: 2,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['test/a.test.js'],
      changedTestFilesTotal: 0,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: Array.from({ length: 101 }, (_, i) => `test/f${i}.test.js`),
      changedTestFilesTotal: 101,
      changedTestFilesTruncated: false,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      changedTestFiles: ['/absolute.test.js'],
      changedTestFilesTotal: 1,
    });

    rejects(EvaluationSummarySchema, {
      ...base,
      findings: [
        {
          ...baseFinding(),
          evidence: [{ ...baseEvidencePointer(), sha: 'c'.repeat(40) }],
        },
      ],
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      findings: [baseFinding(), baseFinding()],
    });
  });

  it('accepts maximum contract-sized records and enforces serialized size refinements', () => {
    const maxEvidence = {
      ...baseEvidencePointer(),
      path: 'a'.repeat(PR_REVIEW_LIMITS.maxPathBytes),
      startLine: 1,
      endLine: 1,
      commandId: 'a'.repeat(64),
      exitCode: 255,
      testId: 'a'.repeat(64),
      excerpt: 'a'.repeat(PR_REVIEW_LIMITS.maxExcerptBytes),
    };
    const maxTest = {
      ...baseTestResult(),
      id: 'a'.repeat(64),
      suite: 'a'.repeat(PR_REVIEW_LIMITS.maxSuiteBytes),
      name: 'a'.repeat(PR_REVIEW_LIMITS.maxNameBytes),
      status: 'incomplete',
      durationMs: PR_REVIEW_LIMITS.maxAttemptDurationMs,
      failureCode: 'runtime_error',
      summary: 'a'.repeat(PR_REVIEW_LIMITS.maxSummaryBytes),
      evidence: maxEvidence,
    };
    const maxAttemptTests = {
      schemaVersion: 1,
      attemptId: '33333333-3333-4333-8333-333333333333',
      tests: Array.from({ length: PR_REVIEW_LIMITS.maxTestsPerAttempt }, () => maxTest),
    };
    expect(Buffer.byteLength(JSON.stringify(maxAttemptTests), 'utf8')).toBeLessThanOrEqual(
      PR_REVIEW_LIMITS.maxAttemptTestsBytes,
    );
    accepts(AttemptTestsSchema, maxAttemptTests);

    const maxComparison = {
      ...baseTestComparison(),
      suite: 'a'.repeat(PR_REVIEW_LIMITS.maxSuiteBytes),
      name: 'a'.repeat(PR_REVIEW_LIMITS.maxNameBytes),
      baseState: 'incomplete',
      headState: 'incomplete',
      class: 'inconclusive',
      testFileChanged: 'unknown',
    };
    const maxComparisonList = {
      schemaVersion: 1,
      evaluationId: '11111111-1111-4111-8111-111111111111',
      comparisons: Array.from({ length: PR_REVIEW_LIMITS.maxComparisons }, (_, i) => ({
        ...maxComparison,
        testId: `test-${i}`,
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(maxComparisonList), 'utf8')).toBeLessThanOrEqual(
      PR_REVIEW_LIMITS.maxComparisonListBytes,
    );
    accepts(ComparisonListSchema, maxComparisonList);

    const maxFinding = {
      ...baseFinding(),
      id: 'finding-0',
      category: 'static_analysis',
      severity: 'medium',
      ruleId: 'lint.rule-0',
      title: 'a'.repeat(PR_REVIEW_LIMITS.maxTitleBytes),
      message: 'a'.repeat(PR_REVIEW_LIMITS.maxMessageBytes),
      totalCount: PR_REVIEW_LIMITS.maxEvidencePerFinding,
      evidence: Array.from({ length: PR_REVIEW_LIMITS.maxEvidencePerFinding }, () => ({
        ...maxEvidence,
        sha: 'a'.repeat(40),
      })),
    };
    const maxChangedTestFiles = Array.from(
      { length: PR_REVIEW_LIMITS.maxChangedTestFiles },
      (_, i) => `test/${String(i).padStart(3, '0')}/${'a'.repeat(247)}`,
    );
    const maxEvaluationSummary = {
      ...baseEvaluationSummary(),
      testFilesChanged: true,
      changedTestFiles: maxChangedTestFiles,
      changedTestFilesTotal: PR_REVIEW_LIMITS.maxChangedTestFiles,
      changedTestFilesTruncated: false,
      findings: Array.from({ length: PR_REVIEW_LIMITS.maxFindings }, (_, i) => ({
        ...maxFinding,
        id: `finding-${i}`,
        ruleId: `lint.rule-${i}`,
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(maxEvaluationSummary), 'utf8')).toBeLessThanOrEqual(
      PR_REVIEW_LIMITS.maxEvaluationSummaryBytes,
    );
    accepts(EvaluationSummarySchema, maxEvaluationSummary);

    // Field limits bound valid records below the serialized ceilings; oversized
    // fields also fail the field schemas but still exercise the outer size checks.
    failsWithMessage(
      AttemptTestsSchema,
      {
        ...baseAttemptTests(),
        tests: Array.from({ length: 6 }, (_, i) => ({
          ...baseTestResult(),
          id: `test-${i}`,
          name: 'a'.repeat(900_000),
        })),
      },
      `exceeds ${PR_REVIEW_LIMITS.maxAttemptTestsBytes} B cap`,
    );
    failsWithMessage(
      ComparisonListSchema,
      {
        ...baseComparisonList(),
        comparisons: Array.from({ length: 5 }, (_, i) => ({
          ...baseTestComparison(),
          testId: `test-${i}`,
          name: 'a'.repeat(900_000),
        })),
      },
      `exceeds ${PR_REVIEW_LIMITS.maxComparisonListBytes} B cap`,
    );
    failsWithMessage(
      EvaluationSummarySchema,
      {
        ...baseEvaluationSummary(),
        findings: [{ ...baseFinding(), message: 'a'.repeat(2_100_000) }],
      },
      `exceeds ${PR_REVIEW_LIMITS.maxEvaluationSummaryBytes} B cap`,
    );
  });

  it('enforces artifact reference caps and artifact payload byte caps and SHA checks', () => {
    accepts(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'attempt_tests',
      bytes: PR_REVIEW_LIMITS.maxAttemptTestsBytes,
    });
    rejects(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'attempt_tests',
      bytes: PR_REVIEW_LIMITS.maxAttemptTestsBytes + 1,
    });
    accepts(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'comparison_list',
      bytes: PR_REVIEW_LIMITS.maxComparisonListBytes,
    });
    rejects(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'comparison_list',
      bytes: PR_REVIEW_LIMITS.maxComparisonListBytes + 1,
    });
    accepts(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'attempt_log_tail',
      bytes: PR_REVIEW_LIMITS.maxLogTailBytes,
    });
    rejects(ArtifactRefSchema, {
      ...baseArtifactRef(),
      kind: 'attempt_log_tail',
      bytes: PR_REVIEW_LIMITS.maxLogTailBytes + 1,
    });

    const testsPayload = Buffer.from(JSON.stringify(NODE_ATTEMPT_TESTS), 'utf8');
    expect(validateArtifactPayload('attempt_tests', testsPayload).testsCount).toBe(1);
    expect(() => validateArtifactPayload('attempt_tests', testsPayload, '0'.repeat(64))).toThrow(
      PrReviewValidationError,
    );
    expect(() =>
      validateArtifactPayload(
        'attempt_tests',
        Buffer.alloc(PR_REVIEW_LIMITS.maxAttemptTestsBytes + 1, 'a'),
      ),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validateArtifactPayload(
        'comparison_list',
        Buffer.alloc(PR_REVIEW_LIMITS.maxComparisonListBytes + 1, 'a'),
      ),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validateArtifactPayload(
        'attempt_log_tail',
        Buffer.alloc(PR_REVIEW_LIMITS.maxLogTailBytes + 1, 'a'),
      ),
    ).toThrow(PrReviewValidationError);
  });

  it('rejects comparison duplicates, oversized lists, and invalid test comparisons', () => {
    accepts(ComparisonListSchema, baseComparisonList());
    rejects(ComparisonListSchema, {
      ...baseComparisonList(),
      comparisons: [baseTestComparison(), baseTestComparison()],
    });
    rejects(ComparisonListSchema, {
      ...baseComparisonList(),
      comparisons: Array.from({ length: PR_REVIEW_LIMITS.maxComparisons + 1 }, (_, i) => ({
        ...baseTestComparison(),
        testId: `test-${i}`,
      })),
    });
    rejects(TestComparisonSchema, { ...baseTestComparison(), class: 'unknown' });
    rejects(TestComparisonSchema, { ...baseTestComparison(), baseState: 'unknown' });
    rejects(TestComparisonSchema, { ...baseTestComparison(), testFileChanged: 'maybe' });
    rejects(TestComparisonSchema, { ...baseTestComparison(), provenance: 'diff_analysis' });
    rejects(TestComparisonSchema, { ...baseTestComparison(), suite: '../escape' });
  });

  it('accepts two hundred findings and rejects more than two hundred in an evaluation', () => {
    const base = baseEvaluationSummary();
    const nonAggregatedFindings = Array.from({ length: PR_REVIEW_LIMITS.maxFindings }, (_, i) => ({
      ...baseFinding(),
      id: `finding-${i}`,
      category: 'static_analysis',
      severity: 'low',
      ruleId: `lint.rule-${i}`,
    }));
    accepts(EvaluationSummarySchema, {
      ...base,
      findings: nonAggregatedFindings,
    });
    rejects(EvaluationSummarySchema, {
      ...base,
      findings: [
        ...nonAggregatedFindings,
        {
          ...baseFinding(),
          id: 'finding-extra',
          category: 'static_analysis',
          severity: 'low',
          ruleId: 'lint.extra',
        },
      ],
    });
  });
});

function expectsTitle(title: string, valid: boolean): void {
  const schema = FindingSchema.safeParse({ ...baseFinding(), title });
  expect(schema.success).toBe(valid);
}

function sanitizedPrReviewTextIsValid(value: string): boolean {
  return FindingSchema.safeParse({ ...baseFinding(), message: value }).success;
}
