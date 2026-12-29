import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxResult, SandboxRunInput, SandboxRunner } from '@grader/sandbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GO_API_DEFAULT_IMAGE,
  analyzeGoApiWorkspace,
  buildGoTestId,
  createGoApiRunner,
  measureGoCyclomaticComplexity,
  parseGoTestJson,
  parseGoVetOutput,
  parseGofmtOutput,
  toHarnessReport,
} from '../index.js';

const createdDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'go-api-runner-'));
  createdDirs.push(dir);
  return dir;
}

function makeSandboxResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    oomKilled: false,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    durationMs: 25,
    ...overrides,
  };
}

function makeMockSandbox(
  handler: (input: SandboxRunInput) => Promise<SandboxResult> | SandboxResult,
): { sandbox: SandboxRunner; calls: SandboxRunInput[] } {
  const calls: SandboxRunInput[] = [];
  const run = vi.fn(async (input: SandboxRunInput) => {
    calls.push(input);
    return handler(input);
  });

  const sandbox: SandboxRunner = {
    run,
    startContainer: vi.fn(),
    runWithServer: vi.fn(),
    verifySupport: vi.fn(() => Promise.resolve()),
    removeStaleSandboxes: vi.fn(() => Promise.resolve(0)),
  };

  return { sandbox, calls };
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('parseGoTestJson & toHarnessReport', () => {
  it('parses all-passing go test -json output', () => {
    const stdout = [
      '{"Time":"2026-12-07T09:00:00Z","Action":"run","Package":"example.com/api","Test":"TestHealth"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"output","Package":"example.com/api","Test":"TestHealth","Output":"=== RUN   TestHealth\\n"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Test":"TestHealth","Elapsed":0.015}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"run","Package":"example.com/api","Test":"TestCreateItem"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Test":"TestCreateItem","Elapsed":0.042}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Elapsed":0.12}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, '', 0);
    expect(parsed.compileFailed).toBe(false);
    expect(parsed.testsTotal).toBe(2);
    expect(parsed.testsPassed).toBe(2);
    expect(parsed.testsFailed).toBe(0);
    expect(parsed.testsSkipped).toBe(0);
    expect(parsed.failingTests).toEqual([]);

    const report = toHarnessReport(parsed);
    expect(report.harness.id).toBe('go-api');
    expect(report.serverReady).toBe(true);
    expect(report.tests).toHaveLength(2);
    expect(report.tests[0]).toMatchObject({
      id: buildGoTestId('example.com/api', 'TestHealth'),
      status: 'passed',
      durationMs: 15,
    });
    expect(report.tests[1]).toMatchObject({
      id: buildGoTestId('example.com/api', 'TestCreateItem'),
      status: 'passed',
      durationMs: 42,
    });
  });

  it('parses partial failures and skipped tests', () => {
    const stdout = [
      '{"Action":"run","Package":"example.com/api","Test":"TestGet"}',
      '{"Action":"pass","Package":"example.com/api","Test":"TestGet","Elapsed":0.01}',
      '{"Action":"run","Package":"example.com/api","Test":"TestCreate/invalid_payload"}',
      '{"Action":"output","Package":"example.com/api","Test":"TestCreate/invalid_payload","Output":"expected 400 got 500\\n"}',
      '{"Action":"fail","Package":"example.com/api","Test":"TestCreate/invalid_payload","Elapsed":0.02}',
      '{"Action":"run","Package":"example.com/api","Test":"TestOptional"}',
      '{"Action":"skip","Package":"example.com/api","Test":"TestOptional","Elapsed":0.0}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0.10}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, '', 1);
    expect(parsed.compileFailed).toBe(false);
    expect(parsed.testsTotal).toBe(3);
    expect(parsed.testsPassed).toBe(1);
    expect(parsed.testsFailed).toBe(1);
    expect(parsed.testsSkipped).toBe(1);
    expect(parsed.failingTests).toEqual(['TestCreate/invalid_payload']);
    expect(parsed.rawLogs).toContain('expected 400 got 500');

    const report = toHarnessReport(parsed);
    expect(report.tests.map((t) => t.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(report.tests[1].code).toBe('test_failed');
  });

  it('handles compilation errors cleanly without crashing', () => {
    const stdout = [
      '{"ImportPath":"example.com/api","Action":"build-output","Output":"# example.com/api\\n"}',
      '{"ImportPath":"example.com/api","Action":"build-output","Output":"./main.go:14:2: undefined: missingSymbol\\n"}',
      '{"ImportPath":"example.com/api","Action":"build-fail"}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, 'FAIL example.com/api [build failed]', 2);
    expect(parsed.compileFailed).toBe(true);
    expect(parsed.testsTotal).toBe(0);
    expect(parsed.testsPassed).toBe(0);
    expect(parsed.rawLogs).toContain('undefined: missingSymbol');

    const report = toHarnessReport(parsed);
    expect(report.serverReady).toBe(false);
    expect(report.tests).toEqual([
      {
        id: 'go-build',
        requirement: 'BUILD',
        level: 'required',
        status: 'error',
        durationMs: 0,
        code: 'compile_error',
      },
    ]);
  });
});

describe('GoApiRunner', () => {
  it('verifies go.mod in install() and runs go mod download with GOPROXY and CGO_ENABLED=0', async () => {
    const dir = await makeTempWorkspace();
    const { sandbox, calls } = makeMockSandbox(() => makeSandboxResult({ exitCode: 0 }));
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
    });

    expect(runner.id).toBe('go-api');
    expect(runner.baseImage).toBe(GO_API_DEFAULT_IMAGE);

    const missingMod = await runner.install({ workspaceDir: dir });
    expect(missingMod.ok).toBe(false);
    expect(calls).toHaveLength(0);

    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const okMod = await runner.install({ workspaceDir: dir });
    expect(okMod.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].image).toBe('golang:1.23-alpine');
    expect(calls[0].command).toEqual(['go', 'mod', 'download']);
    expect(calls[0].allowExecTmp).toBeUndefined();
    expect(calls[0].env).toMatchObject({
      GOPROXY: 'https://proxy.golang.org,direct',
      CGO_ENABLED: '0',
    });
  });

  it('injects official test files and executes go test offline in runTests()', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');

    const { sandbox, calls } = makeMockSandbox(() =>
      makeSandboxResult({
        exitCode: 0,
        stdout: [
          '{"Action":"run","Package":"example.com/api","Test":"TestOfficial"}',
          '{"Action":"pass","Package":"example.com/api","Test":"TestOfficial","Elapsed":0.02}',
        ].join('\n'),
      }),
    );

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_api_test.go',
          content: 'package main\nimport "testing"\nfunc TestOfficial(t *testing.T) {}\n',
        },
      ],
    });

    const result = await runner.runTests({ workspaceDir: dir });
    expect(result.ok).toBe(true);
    expect(result.testsPassed).toBe(1);
    expect(result.testsTotal).toBe(1);

    // Official test files are staged into a temporary copy, never written to the original workspace.
    expect(existsSync(join(dir, 'official_api_test.go'))).toBe(false);

    expect(calls).toHaveLength(1);
    expect(calls[0].networkMode).toEqual({ kind: 'none' });
    expect(calls[0].allowExecTmp).toBe(true);
    expect(calls[0].command).toEqual(['go', 'test', '-p=1', '-v', '-json', '-count=1', './...']);
    expect(calls[0].env).toMatchObject({
      CGO_ENABLED: '0',
      GOPROXY: 'off',
      GOWORK: 'off',
      GOMAXPROCS: '1',
    });
  });

  it('completes two-phase run() and returns a valid HarnessReport', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');

    const { sandbox, calls } = makeMockSandbox((input) => {
      if (input.command[1] === 'mod') {
        return makeSandboxResult({ exitCode: 0 });
      }
      return makeSandboxResult({
        exitCode: 0,
        stdout: [
          '{"Action":"run","Package":"example.com/api","Test":"TestRoutes"}',
          '{"Action":"pass","Package":"example.com/api","Test":"TestRoutes","Elapsed":0.03}',
        ].join('\n'),
      });
    });

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });

    const result = await runner.run({ workspaceDir: dir });
    expect(result.outcome).toBe('completed');
    expect(result.findings).toEqual([]);
    expect(result.report?.harness.id).toBe('go-api');
    expect(result.report?.tests).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('returns missing_entry when go.mod is absent during run()', async () => {
    const dir = await makeTempWorkspace();
    const { sandbox } = makeMockSandbox(() => makeSandboxResult());
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });

    const result = await runner.run({ workspaceDir: dir });
    expect(result).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'missing_entry', level: 'error' }],
    });
  });
});

describe('Go lint, complexity, hygiene, and documentation analysis', () => {
  it('parses gofmt -l and go vet outputs', () => {
    const fmt = parseGofmtOutput('./main.go\nhandlers/user.go\nvendor/lib/x.go\n');
    expect(fmt.warningCount).toBe(2);
    expect(fmt.findings).toEqual([
      'gofmt: main.go is not formatted',
      'gofmt: handlers/user.go is not formatted',
    ]);

    const vet = parseGoVetOutput(
      '',
      '# example.com/api\n./main.go:12:5: fmt.Printf format %d has arg s of wrong type string\n',
    );
    expect(vet.errorCount).toBe(1);
    expect(vet.findings).toEqual([
      'go vet: ./main.go:12:5: fmt.Printf format %d has arg s of wrong type string',
    ]);
  });

  it('computes Go function cyclomatic complexity and ignores comments/strings', () => {
    const goSource = `
      package main

      func simple() int {
        // if for case && || inside comment should not count
        msg := "if a && b || c { for case }"
        _ = msg
        return 1
      }

      func (s *Server) complexHandler(a int, b bool) int {
        if a > 0 && b {
          for i := 0; i < a; i++ {
            switch i {
            case 1:
              if i == 1 || a == 2 {
                return 1
              }
            case 2:
              return 2
            }
          }
        }
        return 0
      }
    `;

    const stats = measureGoCyclomaticComplexity(goSource);
    expect(stats.functionCount).toBe(2);
    // simple = 1, complexHandler = 1 + if + && + for + case + if + || + case = 8
    expect(stats.maxComplexity).toBe(8);
    expect(stats.totalComplexity).toBe(9);
  });

  it('produces a complete QualityResult with vendor/, .env, secret, and README checks', async () => {
    const dir = await makeTempWorkspace();
    await mkdir(join(dir, 'vendor', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'vendor', 'pkg', 'lib.go'), 'package pkg\nfunc X() {}\n');
    await writeFile(join(dir, '.env'), 'PORT=8080\n');
    await writeFile(join(dir, '.env.example'), 'PORT=8080\n');
    await writeFile(join(dir, 'README.md'), '# Go API\n\nRun `go run .` and `go test ./...`.\n');

    const secretToken = 'ghp_1234567890abcdef1234567890abcdef';
    await writeFile(
      join(dir, 'main.go'),
      [
        'package main',
        `const token = "${secretToken}"`,
        'func complexFn(x int) int {',
        '  if x > 0 && x < 10 || x == 42 {',
        '    for i := 0; i < x; i++ {',
        '      if i == 1 || i == 2 {',
        '        switch i {',
        '        case 1:',
        '          if x > 5 { return 1 }',
        '        case 2:',
        '          if x > 6 && x < 9 { return 2 }',
        '        case 3:',
        '          return 3',
        '        }',
        '      }',
        '    }',
        '  }',
        '  return 0',
        '}',
      ].join('\n'),
    );

    const { sandbox, calls } = makeMockSandbox((input) => {
      if (input.command[0] === 'gofmt') {
        return makeSandboxResult({ stdout: 'main.go\n' });
      }
      return makeSandboxResult({
        exitCode: 2,
        stderr: './main.go:3:1: unreachable code\n',
      });
    });

    const result = await analyzeGoApiWorkspace(
      { workspaceDir: dir },
      { sandbox, baseImage: 'golang:1.23-alpine' },
    );

    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.allowExecTmp === undefined)).toBe(true);

    expect(result.lint.warningCount).toBe(1);
    expect(result.lint.errorCount).toBe(1);
    expect(result.complexity.maxComplexity).toBeGreaterThan(10);
    expect(result.complexity.highComplexityFiles).toEqual(['main.go']);
    expect(result.hygiene.hasEnvFile).toBe(true);
    expect(result.hygiene.potentialSecretsCount).toBe(1);
    expect(result.hygiene.findings.join('\n')).toContain('Committed vendor directory detected');
    expect(result.hygiene.findings.join('\n')).not.toContain(secretToken);
    expect(result.documentation).toEqual({
      hasReadme: true,
      hasSetupInstructions: true,
      findings: [],
    });
  });
});

describe('Go report completeness and stable package-aware test ids', () => {
  function makeGoTestLines(
    entries: Array<{ pkg: string; name: string; status?: 'pass' | 'fail' }>,
  ): string {
    return entries
      .flatMap(({ pkg, name, status = 'pass' }) => [
        JSON.stringify({ Action: 'run', Package: pkg, Test: name }),
        JSON.stringify({ Action: status, Package: pkg, Test: name, Elapsed: 0.01 }),
      ])
      .join('\n');
  }

  it('accepts exactly 200 tests without error', () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({
      pkg: 'example.com/api',
      name: `TestCase${i}`,
    }));
    const parsed = parseGoTestJson(makeGoTestLines(entries), '', 0);
    const report = toHarnessReport(parsed);

    expect(report.tests).toHaveLength(200);
    expect(new Set(report.tests.map((t) => t.id)).size).toBe(200);
  });

  it('rejects 201 tests as incomplete in toHarnessReport and runner.run()', async () => {
    const entries = Array.from({ length: 201 }, (_, i) => ({
      pkg: 'example.com/api',
      name: `TestCase${i}`,
    }));
    const stdout = makeGoTestLines(entries);
    const parsed = parseGoTestJson(stdout, '', 0);

    expect(() => toHarnessReport(parsed)).toThrow();

    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const { sandbox } = makeMockSandbox((input) =>
      input.command[1] === 'mod'
        ? makeSandboxResult({ exitCode: 0 })
        : makeSandboxResult({ exitCode: 0, stdout }),
    );
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    const res = await runner.run({ workspaceDir: dir });

    expect(res).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'too_many_tests', level: 'error' }],
    });
  });

  it('marks truncated sandbox output as incomplete and unscorable even when exitCode is 0', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const stdout = makeGoTestLines([{ pkg: 'example.com/api', name: 'TestHealth' }]);
    const { sandbox } = makeMockSandbox((input) =>
      input.command[1] === 'mod'
        ? makeSandboxResult({ exitCode: 0 })
        : makeSandboxResult({ exitCode: 0, stdout, outputTruncated: true }),
    );
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    const testRes = await runner.runTests({ workspaceDir: dir });
    expect(testRes.ok).toBe(false);

    const runRes = await runner.run({ workspaceDir: dir });
    expect(runRes).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'output_truncated', level: 'error' }],
    });
  });

  it('generates distinct readable hashed ids for the same test name in two packages', () => {
    const stdout = makeGoTestLines([
      { pkg: 'example.com/users', name: 'TestCreate' },
      { pkg: 'example.com/orders', name: 'TestCreate' },
    ]);
    const report = toHarnessReport(parseGoTestJson(stdout, '', 0));

    expect(report.tests).toHaveLength(2);
    const [first, second] = report.tests;
    expect(first.id).toMatch(/^testcreate-[a-f0-9]{8}$/);
    expect(second.id).toMatch(/^testcreate-[a-f0-9]{8}$/);
    expect(first.id).not.toBe(second.id);
  });

  it('keeps long test names within 64 chars and distinguishes shared long prefixes', () => {
    const prefix = 'TestVeryLongDescriptiveHandlerScenarioWithManyWordsAndDetails';
    const stdout = makeGoTestLines([
      { pkg: 'example.com/api', name: `${prefix}Alpha` },
      { pkg: 'example.com/api', name: `${prefix}Beta` },
    ]);
    const report = toHarnessReport(parseGoTestJson(stdout, '', 0));

    expect(report.tests).toHaveLength(2);
    for (const t of report.tests) {
      expect(t.id.length).toBeLessThanOrEqual(64);
      expect(t.id).toMatch(/^[a-z0-9-]{1,64}$/);
      expect(t.id).toMatch(/-[a-f0-9]{8}$/);
    }
    expect(report.tests[0].id).not.toBe(report.tests[1].id);
  });

  it('keeps the exact same id for a test when other tests are added or reordered', () => {
    const baseStdout = makeGoTestLines([
      { pkg: 'example.com/users', name: 'TestCreate' },
      { pkg: 'example.com/orders', name: 'TestCreate' },
    ]);
    const reorderedWithExtraStdout = makeGoTestLines([
      { pkg: 'example.com/alpha', name: 'TestCreate' },
      { pkg: 'example.com/orders', name: 'TestCreate' },
      { pkg: 'example.com/users', name: 'TestCreate' },
    ]);

    const baseParsed = parseGoTestJson(baseStdout, '', 0);
    const baseReport = toHarnessReport(baseParsed);
    const reorderedParsed = parseGoTestJson(reorderedWithExtraStdout, '', 0);
    const reorderedReport = toHarnessReport(reorderedParsed);

    const baseByKey = new Map(
      baseParsed.tests.map((t, i) => [`${t.packageName}::${t.name}`, baseReport.tests[i].id]),
    );
    const reorderedByKey = new Map(
      reorderedParsed.tests.map((t, i) => [
        `${t.packageName}::${t.name}`,
        reorderedReport.tests[i].id,
      ]),
    );

    expect(reorderedByKey.get('example.com/users::TestCreate')).toBe(
      baseByKey.get('example.com/users::TestCreate'),
    );
    expect(reorderedByKey.get('example.com/orders::TestCreate')).toBe(
      baseByKey.get('example.com/orders::TestCreate'),
    );
  });

  it('reports out_of_memory (never compile_error) when go test is OOM-killed with build-failed output', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const stdout = [
      '{"Action":"start","Package":"example.com/api"}',
      '{"Action":"output","Package":"example.com/api","Output":"FAIL\\texample.com/api [build failed]\\n"}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0}',
    ].join('\n');
    const { sandbox } = makeMockSandbox((input) =>
      input.command[1] === 'mod'
        ? makeSandboxResult({ exitCode: 0 })
        : makeSandboxResult({
            exitCode: 1,
            oomKilled: true,
            stdout,
            stderr: 'net: /usr/local/go/pkg/tool/linux_amd64/compile: signal: killed\n',
          }),
    );

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    const res = await runner.run({ workspaceDir: dir });

    expect(res).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'out_of_memory', level: 'error' }],
    });
  });

  it('reports out_of_memory when go mod download is OOM-killed', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const { sandbox } = makeMockSandbox(() =>
      makeSandboxResult({ exitCode: 137, oomKilled: true }),
    );
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    const res = await runner.run({ workspaceDir: dir });

    expect(res).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'out_of_memory', level: 'error' }],
    });
  });

  it('still reports compile_error for a real compilation failure without OOM', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const stdout = [
      '{"ImportPath":"example.com/api","Action":"build-output","Output":"./main.go:5:2: undefined: nope\\n"}',
      '{"ImportPath":"example.com/api","Action":"build-fail"}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0}',
    ].join('\n');
    const { sandbox } = makeMockSandbox((input) =>
      input.command[1] === 'mod'
        ? makeSandboxResult({ exitCode: 0 })
        : makeSandboxResult({ exitCode: 1, oomKilled: false, stdout }),
    );
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    const res = await runner.run({ workspaceDir: dir });

    expect(res.outcome).toBe('completed');
    expect(res.findings).toEqual([]);
    expect(res.report?.serverReady).toBe(false);
    expect(res.report?.tests).toEqual([
      {
        id: 'go-build',
        requirement: 'BUILD',
        level: 'required',
        status: 'error',
        durationMs: 0,
        code: 'compile_error',
      },
    ]);
  });

  it('limits parallel compile jobs in both go test and go vet and flags go vet OOM', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    await writeFile(join(dir, 'main.go'), 'package main\nfunc main() {}\n');

    const { sandbox, calls } = makeMockSandbox((input) => {
      if (input.command[1] === 'vet') {
        return makeSandboxResult({ exitCode: 1, oomKilled: true });
      }
      return makeSandboxResult({ exitCode: 0 });
    });

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestHealth(t *testing.T) {}\n',
        },
      ],
    });
    await runner.runTests({ workspaceDir: dir });
    const analysis = await runner.analyze({ workspaceDir: dir });

    const testCall = calls.find((c) => c.command[0] === 'go' && c.command[1] === 'test');
    const vetCall = calls.find((c) => c.command[0] === 'go' && c.command[1] === 'vet');

    expect(testCall?.command).toContain('-p=1');
    expect(testCall?.env?.GOMAXPROCS).toBe('1');
    expect(vetCall?.command).toContain('-p=1');
    expect(vetCall?.env?.GOMAXPROCS).toBe('1');
    expect(analysis.lint.findings).toContain('go vet exceeded memory limit');
  });

  it('adds zero lint error or warning counts when go vet is OOM-killed despite countable output lines', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    await writeFile(join(dir, 'main.go'), 'package main\nfunc main() {}\n');

    const vetStdout = './main.go:4:2: unreachable code\n';
    const vetStderr = './main.go:9:5: fmt.Printf format %d has arg s of wrong type string\n';
    // Sanity check that the parser would normally count both lines.
    expect(parseGoVetOutput(vetStdout, vetStderr).errorCount).toBe(2);

    const { sandbox } = makeMockSandbox((input) => {
      if (input.command[1] === 'vet') {
        return makeSandboxResult({
          exitCode: 1,
          oomKilled: true,
          stdout: vetStdout,
          stderr: vetStderr,
        });
      }
      return makeSandboxResult({ exitCode: 0 });
    });

    const runner = createGoApiRunner({ sandbox, imageExists: () => Promise.resolve(true) });
    const analysis = await runner.analyze({ workspaceDir: dir });

    expect(analysis.lint).toEqual({
      errorCount: 0,
      warningCount: 0,
      findings: ['go vet exceeded memory limit'],
    });
  });
});

describe('Go official test isolation and staging cleanup', () => {
  it('excludes candidate _test.go files (root, subpackage, symlink) and go.work, leaves original workspace untouched, and deletes staging copy', async () => {
    const sandboxRoot = await makeTempWorkspace();
    const dir = join(sandboxRoot, 'submission');
    await mkdir(join(dir, 'subpkg'), { recursive: true });
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    await writeFile(
      join(dir, 'main.go'),
      'package main\nfunc Add(a, b int) int { return a + b }\n',
    );
    await writeFile(
      join(dir, 'extra_root_test.go'),
      'package main\nimport "testing"\nfunc TestFakeRoot(t *testing.T) {}\n',
    );
    await writeFile(
      join(dir, 'subpkg', 'extra_sub_test.go'),
      'package subpkg\nimport "testing"\nfunc TestFakeSub(t *testing.T) {}\n',
    );
    await writeFile(join(dir, 'go.work'), 'go 1.23\nuse .\n');

    const externalTarget = join(await makeTempWorkspace(), 'target_test.go');
    await writeFile(externalTarget, 'package main\n// must never be deleted or modified\n');
    await symlink(externalTarget, join(dir, 'linked_test.go'));

    let stagedDirSeen = '';
    let stagedFilesSeen: string[] = [];
    let stagedEnvSeen: Record<string, string> | undefined;

    const { sandbox } = makeMockSandbox(async (input) => {
      stagedDirSeen = input.workspaceDir;
      stagedEnvSeen = input.env;
      const found: string[] = [];
      async function walk(current: string, prefix: string): Promise<void> {
        for (const entry of await readdir(current, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await walk(join(current, entry.name), rel);
          } else {
            found.push(rel);
          }
        }
      }
      await walk(input.workspaceDir, '');
      stagedFilesSeen = found.sort();

      return makeSandboxResult({
        exitCode: 0,
        stdout: [
          '{"Action":"run","Package":"example.com/api","Test":"TestOfficial"}',
          '{"Action":"pass","Package":"example.com/api","Test":"TestOfficial","Elapsed":0.01}',
        ].join('\n'),
      });
    });

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_api_test.go',
          content: 'package main\nimport "testing"\nfunc TestOfficial(t *testing.T) {}\n',
        },
      ],
    });

    const res = await runner.runTests({ workspaceDir: dir });
    expect(res.ok).toBe(true);

    // Must run on a separate staging copy inside sandboxRoot, never the original workspace.
    expect(stagedDirSeen).not.toBe(dir);
    expect(stagedDirSeen.startsWith(`${sandboxRoot}/`)).toBe(true);
    expect(stagedEnvSeen?.GOWORK).toBe('off');

    // Only official test file and candidate non-test files may be present in the staged copy.
    expect(stagedFilesSeen).toEqual(['go.mod', 'main.go', 'official_api_test.go']);

    // Staging copy must be deleted afterward.
    expect(existsSync(stagedDirSeen)).toBe(false);

    // Original workspace and symlink target must remain untouched.
    expect(existsSync(join(dir, 'extra_root_test.go'))).toBe(true);
    expect(existsSync(join(dir, 'subpkg', 'extra_sub_test.go'))).toBe(true);
    expect(existsSync(join(dir, 'linked_test.go'))).toBe(true);
    expect(existsSync(join(dir, 'go.work'))).toBe(true);
    expect(existsSync(join(dir, 'official_api_test.go'))).toBe(false);
    expect(await readFile(externalTarget, 'utf8')).toBe(
      'package main\n// must never be deleted or modified\n',
    );
  });

  it('deletes the staging copy when sandbox.run throws, times out, or is aborted', async () => {
    for (const mode of ['throw', 'timeout', 'abort'] as const) {
      const sandboxRoot = await makeTempWorkspace();
      const dir = join(sandboxRoot, 'submission');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
      await writeFile(join(dir, 'main.go'), 'package main\nfunc main() {}\n');

      let stagedDirSeen = '';
      const controller = new AbortController();
      if (mode === 'abort') {
        controller.abort();
      }

      const { sandbox } = makeMockSandbox((input) => {
        stagedDirSeen = input.workspaceDir;
        if (mode === 'throw') {
          return Promise.reject(new Error('sandbox boom'));
        }
        return makeSandboxResult({ exitCode: null, timedOut: true });
      });

      const runner = createGoApiRunner({
        sandbox,
        imageExists: () => Promise.resolve(true),
        testFiles: [
          {
            relativePath: 'official_api_test.go',
            content: 'package main\nimport "testing"\nfunc TestOfficial(t *testing.T) {}\n',
          },
        ],
      });

      if (mode === 'throw') {
        await expect(runner.runTests({ workspaceDir: dir })).rejects.toThrow('sandbox boom');
      } else {
        const res = await runner.runTests({ workspaceDir: dir, signal: controller.signal });
        expect(res.timedOut).toBe(true);
      }

      expect(stagedDirSeen).not.toBe(dir);
      expect(existsSync(stagedDirSeen)).toBe(false);
    }
  });

  it('returns no_tests and never falls back when testSuite is missing, unknown, or invalid', async () => {
    const dir = await makeTempWorkspace();
    const suiteDir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    await writeFile(join(dir, 'main.go'), 'package main\nfunc main() {}\n');
    await writeFile(
      join(suiteDir, 'official_test.go'),
      'package main\nimport "testing"\nfunc TestOfficial(t *testing.T) {}\n',
    );

    const { sandbox, calls } = makeMockSandbox(() => makeSandboxResult({ exitCode: 0 }));
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFilesDir: suiteDir,
      testFilesDirBySuite: {
        'go-tasks-api': suiteDir,
      },
    });

    for (const suite of [undefined, 'other-suite', '../go-tasks-api', '__proto__', 'toString']) {
      const res = await runner.run({ workspaceDir: dir, testSuite: suite });
      expect(res).toEqual({
        outcome: 'completed',
        report: null,
        findings: [{ code: 'no_tests', level: 'error' }],
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('returns no_tests when go test reports zero tests without a compile failure', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    await writeFile(join(dir, 'main.go'), 'package main\nfunc main() {}\n');

    const { sandbox } = makeMockSandbox((input) => {
      if (input.command[0] === 'go' && input.command[1] === 'test') {
        return makeSandboxResult({
          exitCode: 0,
          stdout: '{"Action":"skip","Package":"example.com/api","Elapsed":0}\n',
        });
      }
      return makeSandboxResult({ exitCode: 0 });
    });

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_test.go',
          content: 'package main\nimport "testing"\nfunc TestEmpty(t *testing.T) {}\n',
        },
      ],
    });

    const res = await runner.run({ workspaceDir: dir });
    expect(res).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'no_tests', level: 'error' }],
    });
  });
});
