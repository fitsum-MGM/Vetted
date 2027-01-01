import { describe, expect, it } from 'vitest';
import {
  assertEvaluationSummarySize,
  assertRepoFullName,
  assertSafeRepoPath,
  assertSafeText,
  COMPARISON_CLASSES,
  computeSha256Hex,
  escapedJsonBytes,
  normalizeLineEndings,
  PR_REVIEW_LIMITS,
  preparePrReviewLogTail,
  PrReviewValidationError,
  redactLogSecrets,
  sanitizeAndTruncatePrReviewText,
  sanitizePrReviewText,
  truncateToEscapedJsonBytes,
  validateArtifactPayload,
  validateChangedTestFiles,
  validateConfigSource,
  validatePrReviewFindingInput,
  validateSummaryCounts,
  type SummaryCounts,
} from './pr-review-validation.js';

function zeroSummaryCounts(): SummaryCounts {
  return Object.fromEntries(COMPARISON_CLASSES.map((cls) => [cls, 0])) as SummaryCounts;
}

describe('pr-review-validation', () => {
  it('measures text limits in escaped UTF-8 JSON bytes', () => {
    expect(escapedJsonBytes('abc')).toBe(3);
    expect(escapedJsonBytes('a\nb')).toBe(4);
    expect(escapedJsonBytes('a"b')).toBe(4);
    expect(escapedJsonBytes('é')).toBe(2);
    expect(() =>
      assertSafeText('a\n'.repeat(10), {
        maxEscapedBytes: 15,
        allowNewlines: true,
        field: 'summary',
      }),
    ).toThrow(PrReviewValidationError);
  });

  it('rejects NUL, control chars, ANSI escapes, and bidi overrides in text', () => {
    expect(() =>
      assertSafeText('bad\0text', { maxEscapedBytes: 100, allowNewlines: false, field: 'title' }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      assertSafeText('bad\ntext', { maxEscapedBytes: 100, allowNewlines: false, field: 'title' }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      assertSafeText('bad\u001b[31mred\u001b[0m', {
        maxEscapedBytes: 100,
        allowNewlines: false,
        field: 'title',
      }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      assertSafeText('bad\u202Ertl', {
        maxEscapedBytes: 100,
        allowNewlines: false,
        field: 'title',
      }),
    ).toThrow(PrReviewValidationError);
    expect(
      assertSafeText('line1\nline2\tok', {
        maxEscapedBytes: 100,
        allowNewlines: true,
        field: 'summary',
      }),
    ).toBe('line1\nline2\tok');
  });

  it('validates safe repo-relative POSIX paths', () => {
    expect(assertSafeRepoPath('test/person.test.js', 'path')).toBe('test/person.test.js');
    for (const bad of [
      '',
      '/etc/passwd',
      '../secret',
      'a/../b',
      'a/./b',
      'a\\b',
      'C:/windows/path',
      'https://example.com/a',
      'a//b',
    ]) {
      expect(() => assertSafeRepoPath(bad, 'path')).toThrow(PrReviewValidationError);
    }
  });

  it('validates configSource strictly with no unknown keys', () => {
    const valid = {
      ref: 'base',
      sha: 'a'.repeat(40),
      path: '.vetted/review.yml',
      sha256: 'b'.repeat(64),
    };
    expect(validateConfigSource(valid)).toEqual(valid);
    expect(() => validateConfigSource({ ...valid, extra: true })).toThrow(PrReviewValidationError);
    expect(() => validateConfigSource({ ...valid, ref: 'head' })).toThrow(PrReviewValidationError);
  });

  it('validates summaryCounts keys and total', () => {
    const counts = { ...zeroSummaryCounts(), unchanged_pass: 2, new_failure: 1 };
    expect(validateSummaryCounts(counts, 3)).toEqual(counts);
    expect(() => validateSummaryCounts(counts, 4)).toThrow(PrReviewValidationError);
    expect(() => validateSummaryCounts({ ...counts, extra: 0 }, 3)).toThrow(
      PrReviewValidationError,
    );
  });

  it('validates changedTestFiles bounds and truncation flag', () => {
    expect(validateChangedTestFiles(['test/a.test.js'], 1, false)).toEqual(['test/a.test.js']);
    expect(validateChangedTestFiles(['test/a.test.js'], 2, true)).toEqual(['test/a.test.js']);
    expect(() => validateChangedTestFiles(['test/a.test.js'], 2, false)).toThrow(
      PrReviewValidationError,
    );
    expect(() => validateChangedTestFiles(['test/a.test.js'], 0, false)).toThrow(
      PrReviewValidationError,
    );
    expect(() =>
      validateChangedTestFiles(
        Array.from({ length: 101 }, (_, i) => `test/f${i}.test.js`),
        101,
        false,
      ),
    ).toThrow(PrReviewValidationError);
  });

  it('validates attempt_tests, comparison_list, and attempt_log_tail artifacts', () => {
    const testsJson = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        attemptId: '33333333-3333-4333-8333-333333333333',
        tests: [
          {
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
          },
        ],
      }),
      'utf8',
    );
    const meta = validateArtifactPayload('attempt_tests', testsJson, computeSha256Hex(testsJson));
    expect(meta.testsCount).toBe(1);
    expect(meta.bytes).toBe(testsJson.byteLength);

    expect(() => validateArtifactPayload('attempt_tests', testsJson, '0'.repeat(64))).toThrow(
      PrReviewValidationError,
    );

    const dupComparison = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        evaluationId: '11111111-1111-4111-8111-111111111111',
        comparisons: [
          {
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
          },
          {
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
          },
        ],
      }),
      'utf8',
    );
    expect(() => validateArtifactPayload('comparison_list', dupComparison)).toThrow(
      PrReviewValidationError,
    );

    const maxLogTail = Buffer.alloc(PR_REVIEW_LIMITS.maxLogTailBytes, 'x');
    expect(validateArtifactPayload('attempt_log_tail', maxLogTail).bytes).toBe(65_536);
    expect(() =>
      validateArtifactPayload(
        'attempt_log_tail',
        Buffer.alloc(PR_REVIEW_LIMITS.maxLogTailBytes + 1, 'x'),
      ),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validateArtifactPayload('attempt_log_tail', Buffer.from('bad\0log', 'utf8')),
    ).toThrow(PrReviewValidationError);
  });

  it('validates finding evidence counts and truncation flags', () => {
    const validEvidence = {
      kind: 'test_id',
      sha: 'b'.repeat(40),
      path: 'test/a.test.js',
      pathTruncated: false,
      startLine: 1,
      endLine: 5,
      commandId: 'unit-tests',
      exitCode: 1,
      testId: 'test-a-0123456789ab',
      excerpt: 'failed assertion',
      excerptTruncated: false,
    };

    expect(
      validatePrReviewFindingInput({
        findingKey: 'f-cd211354672b',
        category: 'test_regression',
        ruleId: 'test.new_failure',
        title: 'Regression',
        titleTruncated: false,
        message: 'One test failed.',
        messageTruncated: false,
        totalCount: 1,
        evidenceTruncated: false,
        provenance: 'reported_by_pr_run',
        evidence: [validEvidence],
      }),
    ).toHaveLength(1);

    expect(() =>
      validatePrReviewFindingInput({
        findingKey: 'f-cd211354672b',
        category: 'test_regression',
        ruleId: 'test.new_failure',
        title: 'Regression',
        titleTruncated: false,
        message: 'No evidence.',
        messageTruncated: false,
        totalCount: 1,
        evidenceTruncated: false,
        provenance: 'reported_by_pr_run',
        evidence: [],
      }),
    ).toThrow(PrReviewValidationError);
  });

  it('sanitizes hostile input including ANSI, control, bidi, CRLF, and emoji with joiners so strict validation always passes', () => {
    expect(normalizeLineEndings('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');

    const hostileSamples = [
      'ok\u001b[31mred\u001b[0m',
      '\u001b]8;;https://evil.example\u001b\\click\u001b]8;;\u001b\\',
      '\u001b]0;window title\u0007text',
      '\u001bP1;2;3\u001b\\after',
      '\u009b32mgreen\u009b0m',
      '\u001b\u200B[31msplit-ansi',
      'a\0b\x07c\x7fd\x85e\x9ff',
      'line1\r\nline2\rline3\ttab',
      'rtl\u202Eoverride\u2066iso\u2069\u200B\u200C\u200D\u200E\u200F\uFEFFend',
      'family 👨‍👩‍👧‍👦 dev 👩‍💻 flag 🏳️‍🌈 us 🇺🇸 heart ❤️ thumb 👍🏽',
      '\u001b[1;33m👩‍💻\r\n\u202Etest\0case\u001b[0m',
    ];

    for (const sample of hostileSamples) {
      const singleLine = sanitizePrReviewText(sample, { allowNewlines: false });
      expect(
        assertSafeText(singleLine, {
          maxEscapedBytes: 512,
          allowNewlines: false,
          field: 'name',
        }),
      ).toBe(singleLine);

      const multiLine = sanitizePrReviewText(sample, { allowNewlines: true });
      expect(
        assertSafeText(multiLine, {
          maxEscapedBytes: 512,
          allowNewlines: true,
          field: 'message',
        }),
      ).toBe(multiLine);
    }

    // Strict validators still reject raw unsanitized emoji with ZWJ (U+200D) and OSC-ST.
    expect(() =>
      assertSafeText('👩‍💻', { maxEscapedBytes: 100, allowNewlines: false, field: 'name' }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      assertSafeText('\u001b]8;;https://evil.example\u001b\\x', {
        maxEscapedBytes: 100,
        allowNewlines: false,
        field: 'name',
      }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      assertSafeText('bad\x85c1', { maxEscapedBytes: 100, allowNewlines: true, field: 'message' }),
    ).toThrow(PrReviewValidationError);

    // Code-point truncation never splits surrogate pairs and honors escaped byte cap.
    const emojiTruncated = truncateToEscapedJsonBytes('👨‍👩‍👧‍👦'.replace(/\u200D/g, ''), 5);
    expect(emojiTruncated.truncated).toBe(true);
    expect(escapedJsonBytes(emojiTruncated.value)).toBeLessThanOrEqual(5);
    expect(emojiTruncated.value).toBe('👨');

    const sanitizedTruncated = sanitizeAndTruncatePrReviewText('\u001b[31m👩‍💻👩‍💻👩‍💻\u001b[0m', {
      maxEscapedBytes: 12,
      allowNewlines: false,
    });
    expect(sanitizedTruncated.truncated).toBe(true);
    expect(
      assertSafeText(sanitizedTruncated.value, {
        maxEscapedBytes: 12,
        allowNewlines: false,
        field: 'name',
      }),
    ).toBe(sanitizedTruncated.value);
  });

  it('redacts GitHub tokens, private keys, bearer tokens, connection strings, and KEY=value secrets on a best-effort basis', () => {
    const raw = [
      'classic=ghp_1234567890abcdefghijklmnopqrstuvwx',
      'fine=github_pat_1234567890abcdefghijklmnopqrstuvwxyz',
      'oauth=gho_1234567890abcdefghijklmnopqrstuvwx',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature',
      'Authorization: Basic dXNlcjpwYXNz',
      'bearer my-opaque-bearer-token-12345',
      'postgres://admin:supersecret@db.internal:5432/vetted',
      'redis://:redispass@localhost:6379/0',
      'https://x-access-token:ghs_1234567890abcdefghijklmnopqrstuvwx@github.com/org/repo',
      'API_KEY=sk_live_abcdef123456',
      'DB_PASSWORD="my secret pass"',
      "JWT_SECRET='another-secret'",
      'CLIENT_SECRET=topsecret',
      'MY_TOKEN=tok123',
      'apiKey=camelSecret',
      'NODE_ENV=test',
      'TESTS_PASSED=5',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtotallyFakePrivateKeyMaterial',
      '-----END RSA PRIVATE KEY-----',
      'after key line',
    ].join('\n');

    const redacted = redactLogSecrets(raw);
    expect(redacted).not.toContain('ghp_1234567890');
    expect(redacted).not.toContain('github_pat_1234567890');
    expect(redacted).not.toContain('gho_1234567890');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).not.toContain('my-opaque-bearer-token-12345');
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('redispass');
    expect(redacted).not.toContain('ghs_1234567890');
    expect(redacted).not.toContain('sk_live_abcdef123456');
    expect(redacted).not.toContain('my secret pass');
    expect(redacted).not.toContain('another-secret');
    expect(redacted).not.toContain('topsecret');
    expect(redacted).not.toContain('tok123');
    expect(redacted).not.toContain('camelSecret');
    expect(redacted).not.toContain('MIIEowIBAAKCAQEAtotallyFakePrivateKeyMaterial');
    expect(redacted).toContain('NODE_ENV=test');
    expect(redacted).toContain('TESTS_PASSED=5');
    expect(redacted).toContain('after key line');

    // Unclosed private key straddling the end of a log is redacted completely.
    const unclosed =
      'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n' +
      'x'.repeat(PR_REVIEW_LIMITS.maxLogTailBytes + 100);
    const preparedUnclosed = preparePrReviewLogTail(unclosed).toString('utf8');
    expect(preparedUnclosed).not.toContain('b3BlbnNzaC1rZXktdjE=');
    expect(preparedUnclosed).toContain('[REDACTED_PRIVATE_KEY]');

    // ANSI wrapped around a secret is stripped before redaction.
    const ansiSecret = preparePrReviewLogTail(
      '\u001b[31mghp_1234567890abcdefghijklmnopqrstuvwx\u001b[0m\r\nend',
    ).toString('utf8');
    expect(ansiSecret).not.toContain('ghp_1234567890');
    expect(ansiSecret).not.toContain('\u001b');
    expect(ansiSecret).not.toContain('\r');
    expect(ansiSecret).toContain('end');
  });

  it('keeps the last 64 KiB of a log tail without splitting a UTF-8 character', () => {
    // 1 ASCII byte + 1 4-byte emoji + 65,535 ASCII bytes = 65,540 bytes;
    // tail - 65,536 lands inside the 4-byte emoji continuation bytes.
    const raw = `a😀${'b'.repeat(65_535)}`;
    const tail = preparePrReviewLogTail(raw);
    expect(tail.byteLength).toBe(65_535);
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(tail);
    expect(decoded).toBe('b'.repeat(65_535));
    expect(validateArtifactPayload('attempt_log_tail', tail).bytes).toBe(65_535);

    // 64 KiB of newlines is valid UTF-8 and accepted even though escapedJsonBytes > 64 KiB.
    const newlinesTail = preparePrReviewLogTail('\n'.repeat(PR_REVIEW_LIMITS.maxLogTailBytes));
    expect(newlinesTail.byteLength).toBe(PR_REVIEW_LIMITS.maxLogTailBytes);
    expect(validateArtifactPayload('attempt_log_tail', newlinesTail).bytes).toBe(
      PR_REVIEW_LIMITS.maxLogTailBytes,
    );

    // Strict validator rejects ANSI, bidi, and disallowed control chars in attempt_log_tail.
    expect(() =>
      validateArtifactPayload('attempt_log_tail', Buffer.from('\u001b[31mred\u001b[0m', 'utf8')),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validateArtifactPayload('attempt_log_tail', Buffer.from('rtl\u202Etext', 'utf8')),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validateArtifactPayload('attempt_log_tail', Buffer.from('line1\r\nline2', 'utf8')),
    ).toThrow(PrReviewValidationError);
  });

  it('validates owner/name repository format strictly', () => {
    expect(assertRepoFullName('OrgOne/My_Repo.js-2')).toBe('OrgOne/My_Repo.js-2');
    for (const bad of [
      '',
      'noslash',
      '/repo',
      'owner/',
      'a/b/c',
      './repo',
      'owner/.',
      '../repo',
      'owner/..',
      'owner/a..b',
      'owner name/repo',
      `${'a'.repeat(101)}/repo`,
      `owner/${'b'.repeat(101)}`,
    ]) {
      expect(() => assertRepoFullName(bad), bad).toThrow(PrReviewValidationError);
    }
  });

  it('enforces ADR-016 minimum length of 1 for suite, name, title, and message', () => {
    const baseTest = {
      id: 'test-a-0123456789ab',
      suite: 'test/a.test.js',
      suiteTruncated: false,
      name: 'test a',
      nameTruncated: false,
      status: 'passed',
      durationMs: 1,
      failureCode: null,
      summary: null,
      summaryTruncated: false,
      evidence: null,
      provenance: 'reported_by_pr_run',
    };
    const makeTestsBuf = (overrides: Record<string, unknown>) =>
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          attemptId: '33333333-3333-4333-8333-333333333333',
          tests: [{ ...baseTest, ...overrides }],
        }),
        'utf8',
      );
    expect(() => validateArtifactPayload('attempt_tests', makeTestsBuf({ suite: '' }))).toThrow(
      PrReviewValidationError,
    );
    expect(() => validateArtifactPayload('attempt_tests', makeTestsBuf({ name: '' }))).toThrow(
      PrReviewValidationError,
    );

    const baseComparison = {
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
    const makeCompBuf = (overrides: Record<string, unknown>) =>
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          evaluationId: '11111111-1111-4111-8111-111111111111',
          comparisons: [{ ...baseComparison, ...overrides }],
        }),
        'utf8',
      );
    expect(() => validateArtifactPayload('comparison_list', makeCompBuf({ suite: '' }))).toThrow(
      PrReviewValidationError,
    );
    expect(() => validateArtifactPayload('comparison_list', makeCompBuf({ name: '' }))).toThrow(
      PrReviewValidationError,
    );

    const validEvidence = {
      kind: 'diff_path',
      sha: 'b'.repeat(40),
      path: 'test/a.test.js',
      pathTruncated: false,
      excerptTruncated: false,
    };
    expect(() =>
      validatePrReviewFindingInput({
        findingKey: 'f-aa25fa7048c8',
        category: 'test_modified',
        ruleId: 'diff.tests_modified',
        title: '',
        titleTruncated: false,
        message: 'ok',
        messageTruncated: false,
        totalCount: 1,
        evidenceTruncated: false,
        provenance: 'diff_analysis',
        evidence: [validEvidence],
      }),
    ).toThrow(PrReviewValidationError);
    expect(() =>
      validatePrReviewFindingInput({
        findingKey: 'f-aa25fa7048c8',
        category: 'test_modified',
        ruleId: 'diff.tests_modified',
        title: 'ok',
        titleTruncated: false,
        message: '',
        messageTruncated: false,
        totalCount: 1,
        evidenceTruncated: false,
        provenance: 'diff_analysis',
        evidence: [validEvidence],
      }),
    ).toThrow(PrReviewValidationError);
  });

  it('enforces the 2 MiB EvaluationSummary limit', () => {
    const exactOk = { data: 'a'.repeat(PR_REVIEW_LIMITS.maxEvaluationSummaryBytes - 11) };
    expect(assertEvaluationSummarySize(exactOk)).toBe(PR_REVIEW_LIMITS.maxEvaluationSummaryBytes);

    const tooBig = { data: 'a'.repeat(PR_REVIEW_LIMITS.maxEvaluationSummaryBytes - 10) };
    expect(() => assertEvaluationSummarySize(tooBig)).toThrow(PrReviewValidationError);
  });
});
