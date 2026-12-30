import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const FIXTURES_ROOT = resolve(__dirname, '../../../fixtures/pr-review');

const EXPECTED_CASES = [
  'stable-pass',
  'stable-fail',
  'flaky',
  'new-failure',
  'infrastructure-error',
  'removed-test',
  'head-load-failure',
  'fixed-test',
] as const;

const ALLOWED_EVALUATION_STATUSES = new Set(['completed', 'incomplete', 'infrastructure_error']);

const ALLOWED_ATTEMPT_STATUSES = new Set([
  'completed',
  'install_failed',
  'build_failed',
  'unexplained_exit_failure',
  'incomplete',
  'timed_out',
  'oom_killed',
  'infra_error',
]);

const ALLOWED_INCOMPLETE_REASONS = new Set([
  'tests_limit_exceeded',
  'comparisons_limit_exceeded',
  'findings_limit_exceeded',
  'output_limit_exceeded',
  'payload_limit_exceeded',
  'attempt_timeout',
  'total_timeout',
  'invalid_report',
  'run_failed',
]);

const ALLOWED_COMPARISON_CLASSES = new Set([
  'new_failure',
  'already_failing',
  'fixed',
  'unchanged_pass',
  'added',
  'removed',
  'flaky',
  'inconclusive',
  'infrastructure_error',
]);

const ALLOWED_FINDING_RULE_IDS = new Set([
  'run.head_install_failed',
  'run.head_build_failed',
  'run.head_unexplained_exit',
  'run.head_timed_out',
  'run.head_oom_killed',
  'run.base_install_failed',
  'run.base_build_failed',
  'run.base_unexplained_exit',
  'run.base_timed_out',
  'run.base_oom_killed',
  'test.new_failure',
  'test.head_failed',
  'test.passed_then_skipped',
  'test.failed_then_skipped',
  'test.head_timeout',
  'test.fixed_in_modified_file',
  'test.removed',
  'diff.tests_modified',
]);

const TEST_ID_RE = /^[a-z0-9-]{1,64}$/;
const TAP_RESULT_RE = /^(ok|not ok) \d+ - (.+)$/;

interface ExpectedTest {
  name: string;
  status: 'passed' | 'failed';
}

interface ExpectedAttempt {
  attemptNumber: number;
  env: Record<string, string>;
  exitCode: number;
  attemptStatus: string;
  tests: Record<string, ExpectedTest>;
}

interface InjectedFault {
  kind: string;
  phase: string;
  description: string;
}

interface ExpectedFixture {
  schemaVersion: number;
  case: string;
  suite: string;
  testFilesChanged: boolean;
  changedTestFiles: string[];
  injectedFault: InjectedFault | null;
  attempts: {
    base: ExpectedAttempt[];
    head: ExpectedAttempt[];
  };
  evaluationStatus: string;
  incompleteReason: string | null;
  classesByTestId: Record<string, string>;
  findingRuleIds: string[];
  mayLookClean: boolean;
  adrUnresolved: string[];
}

function computeAdr016TestId(suite: string, name: string): string {
  const hash = createHash('sha256').update(`${suite}\0${name}`, 'utf8').digest('hex').slice(0, 12);
  const rawSlug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = (rawSlug || 'test').slice(0, 51);
  return `${slug}-${hash}`;
}

function runNodeTestTap(
  cwd: string,
  extraEnv: Record<string, string> = {},
): { exitCode: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, ['--test', '--test-reporter=tap'], {
      cwd,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, output: stdout };
  } catch (err) {
    const execErr = err as { status?: number | null; stdout?: string; stderr?: string };
    return {
      exitCode: execErr.status ?? 1,
      output: `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`,
    };
  }
}

function parseTopLevelTapResults(
  output: string,
): Array<{ name: string; status: 'passed' | 'failed' }> {
  const results: Array<{ name: string; status: 'passed' | 'failed' }> = [];
  for (const line of output.split(/\r?\n/)) {
    const match = TAP_RESULT_RE.exec(line);
    if (!match) {
      continue;
    }
    const outcome = match[1];
    const name = match[2];
    if (outcome === undefined || name === undefined) {
      continue;
    }
    results.push({
      name: name.trim(),
      status: outcome === 'ok' ? 'passed' : 'failed',
    });
  }
  return results;
}

describe('PR review acceptance sample fixtures', () => {
  it('matches ADR-016 Section 1.6 canonical test ID examples', () => {
    expect(computeAdr016TestId('test/person.test.js', 'create person > rejects missing name')).toBe(
      'create-person-rejects-missing-name-2eff81fc726f',
    );
    expect(computeAdr016TestId('example.com/tasksapi', 'TestCreateTask/invalid_age')).toBe(
      'testcreatetask-invalid-age-dd8405cd95f7',
    );
  });

  it('contains all 8 acceptance cases with dependency-free Node projects', () => {
    const dirs = readdirSync(FIXTURES_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs).toEqual([...EXPECTED_CASES].sort());

    for (const caseName of EXPECTED_CASES) {
      for (const side of ['base', 'head'] as const) {
        const pkgPath = resolve(FIXTURES_ROOT, caseName, side, 'package.json');
        expect(existsSync(pkgPath), pkgPath).toBe(true);
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        expect(pkg.dependencies ?? {}, `${caseName}/${side} dependencies`).toEqual({});
        expect(pkg.devDependencies ?? {}, `${caseName}/${side} devDependencies`).toEqual({});
      }
    }
  });

  for (const caseName of EXPECTED_CASES) {
    it(`verifies ${caseName} against expected.json and ADR-016 allowed values`, () => {
      const caseDir = resolve(FIXTURES_ROOT, caseName);
      const expected = JSON.parse(
        readFileSync(resolve(caseDir, 'expected.json'), 'utf8'),
      ) as ExpectedFixture;

      // Validate allowed enum values and schema version.
      expect(expected.schemaVersion).toBe(1);
      expect(expected.case).toBe(caseName);
      expect(ALLOWED_EVALUATION_STATUSES.has(expected.evaluationStatus)).toBe(true);
      if (expected.evaluationStatus === 'incomplete') {
        expect(
          expected.incompleteReason !== null &&
            ALLOWED_INCOMPLETE_REASONS.has(expected.incompleteReason),
        ).toBe(true);
      } else {
        expect(expected.incompleteReason).toBeNull();
      }
      expect(expected.adrUnresolved).toEqual([]);
      for (const [id, cls] of Object.entries(expected.classesByTestId)) {
        expect(TEST_ID_RE.test(id), `invalid testId: ${id}`).toBe(true);
        expect(ALLOWED_COMPARISON_CLASSES.has(cls), `invalid class: ${cls}`).toBe(true);
      }
      for (const ruleId of expected.findingRuleIds) {
        expect(ALLOWED_FINDING_RULE_IDS.has(ruleId), `invalid ruleId: ${ruleId}`).toBe(true);
      }

      // Verify testFilesChanged matches actual base vs head test file content.
      const baseTest = readFileSync(resolve(caseDir, 'base', expected.suite), 'utf8');
      const headTest = readFileSync(resolve(caseDir, 'head', expected.suite), 'utf8');
      expect(expected.testFilesChanged).toBe(baseTest !== headTest);
      expect(expected.changedTestFiles).toEqual(expected.testFilesChanged ? [expected.suite] : []);

      // Check infrastructure-error directly: fault is harness-injected and both repos pass.
      if (expected.injectedFault !== null) {
        expect(expected.injectedFault.phase).toBe('before_launch');
        expect(expected.attempts.base).toEqual([]);
        expect(expected.attempts.head).toEqual([]);
        for (const side of ['base', 'head'] as const) {
          const run = runNodeTestTap(resolve(caseDir, side));
          expect(run.exitCode, `${caseName}/${side} exitCode`).toBe(0);
          const parsed = parseTopLevelTapResults(run.output);
          expect(parsed.length).toBeGreaterThan(0);
          expect(parsed.every((t) => t.status === 'passed')).toBe(true);
        }
        return;
      }

      // Run every scheduled attempt on base and head with node --test.
      for (const side of ['base', 'head'] as const) {
        const attempts = expected.attempts[side];
        expect(attempts.length, `${caseName}/${side} attempt count`).toBeGreaterThanOrEqual(1);
        expect(attempts.length, `${caseName}/${side} attempt cap`).toBeLessThanOrEqual(2);

        for (const attempt of attempts) {
          expect(ALLOWED_ATTEMPT_STATUSES.has(attempt.attemptStatus)).toBe(true);
          const run = runNodeTestTap(resolve(caseDir, side), attempt.env);
          expect(run.exitCode, `${caseName}/${side} attempt ${attempt.attemptNumber}`).toBe(
            attempt.exitCode,
          );

          const parsed = parseTopLevelTapResults(run.output);

          if (attempt.attemptStatus === 'build_failed') {
            expect(run.output).toMatch(/SyntaxError/);
            expect(Object.keys(attempt.tests)).toHaveLength(0);
            expect(parsed).toEqual([{ name: expected.suite, status: 'failed' }]);
            expect(expected.evaluationStatus).toBe('incomplete');
            expect(expected.incompleteReason).toBe('run_failed');
            continue;
          }

          const observed: Record<string, ExpectedTest> = {};
          for (const testResult of parsed) {
            const id = computeAdr016TestId(expected.suite, testResult.name);
            expect(TEST_ID_RE.test(id)).toBe(true);
            observed[id] = testResult;
          }
          expect(observed).toEqual(attempt.tests);
        }
      }
    });
  }
});
