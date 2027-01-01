import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as adapter from './pr-review-validation.js';
import * as pure from '@grader/pr-review';

describe('pr-review-validation adapter', () => {
  it('re-exports the pure package functions without local copies', () => {
    const expectedExports = [
      'COMPARISON_CLASSES',
      'PR_REVIEW_LIMITS',
      'PrReviewValidationError',
      'assertCommandId',
      'assertEvaluationSummarySize',
      'assertExternalRunId',
      'assertRepoFullName',
      'assertSafeRepoPath',
      'assertSafeText',
      'assertSha1Hex',
      'assertSha256Hex',
      'computeSha256Hex',
      'escapedJsonBytes',
      'getArtifactByteLimit',
      'normalizeLineEndings',
      'preparePrReviewLogTail',
      'redactLogSecrets',
      'sanitizeAndTruncatePrReviewText',
      'sanitizePrReviewText',
      'truncateToEscapedJsonBytes',
      'validateArtifactPayload',
      'validateChangedTestFiles',
      'validateConfigSource',
      'validateEvidencePointer',
      'validatePrReviewFindingInput',
      'validateSummaryCounts',
    ];

    expect(Object.keys(adapter).sort()).toEqual([...expectedExports].sort());
    for (const name of expectedExports) {
      expect(adapter[name as keyof typeof adapter]).toBe(pure[name as keyof typeof pure]);
    }
  });

  it('keeps the db module as a thin re-export with no duplicated rules', () => {
    const source = readFileSync(new URL('./pr-review-validation.ts', import.meta.url), 'utf8');
    expect(source).toContain("from '@grader/pr-review'");
    expect(source).not.toMatch(/\b(?:function|class)\s+[A-Za-z0-9_]/);
    expect(source).not.toMatch(/\bconst\s+[A-Za-z0-9_]/);
    expect(source).not.toContain('node:crypto');
    expect(source).not.toContain('ANSI_ESCAPE');
    expect(source).not.toContain('Prisma');
  });

  it('has no database or Prisma dependency in the pure package', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../../pr-review/package.json', import.meta.url), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(packageJson.dependencies ?? {}).toEqual({ zod: '^4.6.7' });

    const source = readFileSync(
      new URL('../../pr-review/src/pr-review-validation.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('@prisma');
    expect(source).not.toContain('generated/prisma');
    expect(source).not.toContain("from '@grader/db'");
  });
});
