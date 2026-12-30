import type { Finding, HarnessReport } from '@grader/runners';
import type { QualityResult } from '@grader/shared';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING_CONFIG,
  scoreDocumentationCategory,
  scoreHygieneCategory,
  scoreQualityCategory,
  scoreResultSchema,
  scoreRun,
} from './index.js';

function makePerfectReport(): HarnessReport {
  return {
    schemaVersion: 1,
    harness: { name: 'node-crud', version: '1.0.0' },
    serverReady: true,
    port: 3000,
    tests: [
      {
        id: 't-1',
        name: 'Health check',
        requirement: 'REQ-1',
        level: 'required',
        status: 'passed',
        durationMs: 10,
      },
    ],
    durationMs: 25,
  };
}

function makeCleanQuality(): QualityResult {
  return {
    lint: { errorCount: 0, warningCount: 0, findings: [] },
    complexity: { maxComplexity: 0, averageComplexity: 0, highComplexityFiles: [] },
    hygiene: { hasNodeModules: false, hasEnvFile: false, potentialSecretsCount: 0, findings: [] },
    documentation: { hasReadme: true, hasSetupInstructions: true, findings: [] },
  };
}

describe('Quality, hygiene, and documentation category scoring', () => {
  it('computes 100 across all categories and full non-partial total on a clean repository', () => {
    const result = scoreRun(
      {
        report: makePerfectReport(),
        findings: [],
        quality: makeCleanQuality(),
      },
      DEFAULT_SCORING_CONFIG,
    );

    expect(scoreResultSchema.safeParse(result).success).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.unmeasured).toEqual([]);
    expect(result.total).toBe(100);
    expect(result.categories.quality.status).toBe('measured');
    expect(result.categories.quality.score).toBe(100);
    expect(result.categories.quality.effectiveWeight).toBe(20);
    expect(result.categories.hygiene.score).toBe(100);
    expect(result.categories.hygiene.effectiveWeight).toBe(10);
    expect(result.categories.documentation.status).toBe('measured');
    expect(result.categories.documentation.score).toBe(100);
    expect(result.categories.documentation.effectiveWeight).toBe(5);
  });

  it('deducts points deterministically for lint errors, warnings, and high-complexity files', () => {
    const quality = makeCleanQuality();
    quality.lint = { errorCount: 2, warningCount: 3, findings: ['err1', 'err2'] };
    quality.complexity = {
      maxComplexity: 14,
      averageComplexity: 14,
      highComplexityFiles: ['src/complex.js'],
    };

    const subScore = scoreQualityCategory(quality);
    // 100 - (2 * 10) - (3 * 2) - (1 * 10) = 100 - 20 - 6 - 10 = 64
    expect(subScore.score).toBe(64);
    expect(subScore.findings).toEqual([
      '2 lint error(s) (-20 pts)',
      '3 lint warning(s) (-6 pts)',
      '1 high-complexity file(s) (-10 pts)',
    ]);

    const runResult = scoreRun(
      {
        report: makePerfectReport(),
        findings: [],
        quality,
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.categories.quality.score).toBe(64);
    // 50 + 15 + 10 + 5 + (20 * 0.64 = 12.8) = 92.8
    expect(runResult.total).toBe(92.8);
  });

  it('penalizes committed node_modules, .env files, and potential secrets without double-counting node_modules', () => {
    const quality = makeCleanQuality();
    quality.hygiene = {
      hasNodeModules: true,
      hasEnvFile: true,
      potentialSecretsCount: 1,
      findings: ['Committed node_modules', 'Committed .env', 'Secret detected'],
    };
    const findings: Finding[] = [{ code: 'committed_node_modules', level: 'warning' }];

    const subScore = scoreHygieneCategory(findings, DEFAULT_SCORING_CONFIG, quality);
    // 100 - 30 (node_modules once) - 30 (.env) - 40 (1 secret) = 0
    expect(subScore.score).toBe(0);
    expect(subScore.findings).toEqual([
      'Committed node_modules directory detected (-30 pts)',
      'Committed .env file detected (-30 pts)',
      '1 potential secret(s) detected (-40 pts)',
    ]);

    const runResult = scoreRun(
      {
        report: makePerfectReport(),
        findings,
        quality,
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.categories.hygiene.score).toBe(0);
    // 50 + 20 + 15 + 0 + 5 = 90
    expect(runResult.total).toBe(90);
  });

  it('scores documentation for missing README, README without instructions, and full README', () => {
    const missing = makeCleanQuality();
    missing.documentation = { hasReadme: false, hasSetupInstructions: false, findings: [] };
    expect(scoreDocumentationCategory(missing)).toEqual({
      score: 0,
      findings: ['Missing README.md at repository root'],
    });

    const partialReadme = makeCleanQuality();
    partialReadme.documentation = { hasReadme: true, hasSetupInstructions: false, findings: [] };
    expect(scoreDocumentationCategory(partialReadme)).toEqual({
      score: 50,
      findings: ['README.md present (+50 pts)', 'README.md is missing setup or run instructions'],
    });

    expect(scoreDocumentationCategory(makeCleanQuality())).toEqual({
      score: 100,
      findings: ['README.md present with setup/run instructions (+100 pts)'],
    });
  });

  it('gracefully falls back when QualityResult is omitted', () => {
    expect(scoreQualityCategory(undefined)).toEqual({
      score: 0,
      findings: ['Quality analysis was not provided'],
    });
    expect(scoreDocumentationCategory(undefined)).toEqual({
      score: 0,
      findings: ['Documentation analysis was not provided'],
    });

    const runResult = scoreRun(
      { report: makePerfectReport(), findings: [] },
      DEFAULT_SCORING_CONFIG,
    );
    expect(runResult.partial).toBe(true);
    expect(runResult.unmeasured).toEqual(['quality', 'documentation']);
    expect(runResult.categories.quality.status).toBe('not_measured');
    expect(runResult.categories.documentation.status).toBe('not_measured');
  });

  it('scores quality and hygiene as 0 with readable explanations when findings include missing_entry', () => {
    const missingEntryFindings: Finding[] = [{ code: 'missing_entry', level: 'error' }];
    const emptyQuality: QualityResult = {
      lint: { errorCount: 0, warningCount: 0, findings: [] },
      complexity: { maxComplexity: 0, averageComplexity: 0, highComplexityFiles: [] },
      hygiene: { hasNodeModules: false, hasEnvFile: false, potentialSecretsCount: 0, findings: [] },
      documentation: { hasReadme: false, hasSetupInstructions: false, findings: [] },
    };

    const withQuality = scoreRun(
      { report: null, findings: missingEntryFindings, quality: emptyQuality },
      DEFAULT_SCORING_CONFIG,
    );
    expect(withQuality.total).toBe(0);
    expect(withQuality.categories.quality.status).toBe('measured');
    expect(withQuality.categories.quality.score).toBe(0);
    expect(withQuality.categories.quality.contribution).toBe(0);
    expect(withQuality.categories.quality.details).toMatchObject({
      findings: ['Missing entry file; code quality could not be evaluated (0 pts)'],
    });
    expect(withQuality.categories.hygiene.score).toBe(0);
    expect(withQuality.categories.hygiene.contribution).toBe(0);
    expect(withQuality.categories.hygiene.notes).toContain('missing_entry');
    expect(withQuality.categories.hygiene.details.findings).toContain(
      'Missing entry file; repository hygiene could not be evaluated (0 pts)',
    );

    // Without quality analysis (partial scoring), hygiene is still 0 with a readable explanation.
    const withoutQuality = scoreRun(
      { report: null, findings: missingEntryFindings },
      DEFAULT_SCORING_CONFIG,
    );
    expect(withoutQuality.partial).toBe(true);
    expect(withoutQuality.total).toBe(0);
    expect(withoutQuality.categories.quality.status).toBe('not_measured');
    expect(withoutQuality.categories.hygiene.score).toBe(0);
    expect(withoutQuality.categories.hygiene.notes).toContain('missing_entry');
    expect(withoutQuality.categories.hygiene.details.findings).toContain(
      'Missing entry file; repository hygiene could not be evaluated (0 pts)',
    );

    // Other findings (e.g. wrong_port) keep existing behavior unchanged.
    const wrongPort = scoreRun(
      {
        report: null,
        findings: [{ code: 'wrong_port', level: 'error' }],
        quality: emptyQuality,
      },
      DEFAULT_SCORING_CONFIG,
    );
    expect(wrongPort.categories.quality.score).toBe(100);
    expect(wrongPort.categories.hygiene.score).toBe(100);
    expect(wrongPort.total).toBe(30);
  });

  it('keeps previously stored scoreBreakdown JSON without hygiene.details.findings valid', () => {
    const legacyStored = {
      scoringVersion: 1,
      total: 30,
      partial: false,
      unmeasured: [],
      notes: [],
      tests: { passed: 0, total: 0 },
      categories: {
        functional: {
          status: 'measured',
          weight: 50,
          effectiveWeight: 50,
          score: 0,
          contribution: 0,
          notes: ['no_tests'],
          details: { earnedPoints: 0, possiblePoints: 0, tests: [] },
        },
        checklist: {
          status: 'measured',
          weight: 15,
          effectiveWeight: 15,
          score: 0,
          contribution: 0,
          notes: ['no_requirements'],
          details: { satisfied: [], unsatisfied: [] },
        },
        hygiene: {
          status: 'measured',
          weight: 10,
          effectiveWeight: 10,
          score: 100,
          contribution: 10,
          notes: ['missing_entry'],
          details: { penaltiesApplied: [] },
        },
        quality: {
          status: 'measured',
          weight: 20,
          effectiveWeight: 20,
          score: 100,
          contribution: 20,
          notes: [],
          details: {
            errorCount: 0,
            warningCount: 0,
            maxComplexity: 0,
            averageComplexity: 0,
            highComplexityFiles: [],
            findings: ['No lint or complexity issues detected'],
          },
        },
        documentation: {
          status: 'measured',
          weight: 5,
          effectiveWeight: 5,
          score: 0,
          contribution: 0,
          notes: [],
          details: {
            hasReadme: false,
            hasSetupInstructions: false,
            findings: ['Missing README.md at repository root'],
          },
        },
      },
    };
    expect(scoreResultSchema.parse(legacyStored).total).toBe(30);
  });
});
