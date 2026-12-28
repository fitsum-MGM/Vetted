import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createSandboxRunner } from '@grader/sandbox';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  GO_API_DEFAULT_IMAGE,
  buildGoTestId,
  createGoApiRunner,
  type GoApiRunner,
} from '../index.js';

const execFileAsync = promisify(execFile);

describe.runIf(process.env.SANDBOX_TESTS === '1')('go-api Docker integration tests', () => {
  let rootDir: string;
  let runner: GoApiRunner;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'go-api-docker-'));
    chmodSync(rootDir, 0o755);
    const sandbox = createSandboxRunner({ root: rootDir });
    runner = createGoApiRunner({
      sandbox,
      baseImage: GO_API_DEFAULT_IMAGE,
      testFiles: [
        {
          relativePath: 'official_add_test.go',
          content: [
            'package main',
            '',
            'import "testing"',
            '',
            'func TestAdd(t *testing.T) {',
            '\tif got := Add(2, 3); got != 5 {',
            '\t\tt.Fatalf("Add(2, 3) = %d, want 5", got)',
            '\t}',
            '}',
            '',
          ].join('\n'),
        },
      ],
    });
  });

  afterEach(async () => {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-aq',
      '--filter',
      'label=grader.sandbox=1',
    ]);
    expect(stdout.trim()).toBe('');
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('runs a stdlib-only Go submission through go-api runner in real Docker', async () => {
    const ws = mkdtempSync(join(rootDir, 'sub-'));
    chmodSync(ws, 0o755);
    writeFileSync(join(ws, 'go.mod'), 'module example.com/hello\n\ngo 1.23\n');
    chmodSync(join(ws, 'go.mod'), 0o644);
    writeFileSync(
      join(ws, 'main.go'),
      ['package main', '', 'func Add(a, b int) int {', '\treturn a + b', '}', ''].join('\n'),
    );
    chmodSync(join(ws, 'main.go'), 0o644);

    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.findings).toEqual([]);
    expect(res.report).not.toBeNull();
    expect(res.report?.serverReady).toBe(true);
    expect(res.report?.tests).toHaveLength(1);
    expect(res.report?.tests[0]).toMatchObject({
      id: buildGoTestId('example.com/hello', 'TestAdd'),
      status: 'passed',
    });
  }, 60_000);

  it('ignores extra passing _test.go files submitted in root and subpackage in real Docker', async () => {
    const ws = mkdtempSync(join(rootDir, 'sub-extra-'));
    chmodSync(ws, 0o755);
    mkdirSync(join(ws, 'subpkg'), { recursive: true });
    chmodSync(join(ws, 'subpkg'), 0o755);
    writeFileSync(join(ws, 'go.mod'), 'module example.com/hello\n\ngo 1.23\n');
    writeFileSync(
      join(ws, 'main.go'),
      ['package main', '', 'func Add(a, b int) int {', '\treturn a + b', '}', ''].join('\n'),
    );
    writeFileSync(
      join(ws, 'extra_root_test.go'),
      ['package main', '', 'import "testing"', '', 'func TestExtraRoot(t *testing.T) {}', ''].join(
        '\n',
      ),
    );
    writeFileSync(
      join(ws, 'subpkg', 'extra_sub_test.go'),
      ['package subpkg', '', 'import "testing"', '', 'func TestExtraSub(t *testing.T) {}', ''].join(
        '\n',
      ),
    );
    chmodSync(join(ws, 'go.mod'), 0o644);
    chmodSync(join(ws, 'main.go'), 0o644);
    chmodSync(join(ws, 'extra_root_test.go'), 0o644);
    chmodSync(join(ws, 'subpkg', 'extra_sub_test.go'), 0o644);

    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.findings).toEqual([]);
    expect(res.report).not.toBeNull();
    expect(res.report?.tests).toHaveLength(1);
    expect(res.report?.tests[0]).toMatchObject({
      id: buildGoTestId('example.com/hello', 'TestAdd'),
      status: 'passed',
    });

    // Original workspace must remain unchanged.
    expect(existsSync(join(ws, 'extra_root_test.go'))).toBe(true);
    expect(existsSync(join(ws, 'subpkg', 'extra_sub_test.go'))).toBe(true);
    expect(existsSync(join(ws, 'official_add_test.go'))).toBe(false);
  }, 60_000);
});
