import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
});
