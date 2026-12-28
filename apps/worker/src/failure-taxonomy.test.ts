import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateRunnerOutputForStorage } from '@grader/runners';
import { UNSCORABLE_REASONS } from '@grader/scoring';
import { describeFailureReason, isFailureReason } from '@grader/shared';

const workerSrcDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(workerSrcDir, '../../..');
const runnersSrcDir = join(repoRoot, 'packages/runners/src');

function listTsSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTsSourceFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractMatches(filePath: string, pattern: RegExp): string[] {
  const source = readFileSync(filePath, 'utf8');
  const results: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const value = match[1];
    if (value !== undefined) {
      results.push(value);
    }
  }
  return results;
}

function collectStoredFailureReasons(): Set<string> {
  const reasons = new Set<string>();

  for (const file of listTsSourceFiles(workerSrcDir)) {
    for (const reason of extractMatches(file, /failureReason:\s*['"]([^'"]+)['"]/g)) {
      reasons.add(reason);
    }
  }

  for (const file of listTsSourceFiles(runnersSrcDir)) {
    for (const errorCode of extractMatches(file, /errorCode:\s*['"]([^'"]+)['"]/g)) {
      reasons.add(errorCode);
    }
  }

  for (const unscorableReason of UNSCORABLE_REASONS) {
    reasons.add(`unscorable_${unscorableReason}`);
  }

  const invalidOutput = validateRunnerOutputForStorage(null);
  if (!invalidOutput.ok) {
    reasons.add(invalidOutput.reason);
  }

  return reasons;
}

describe('worker failure reasons taxonomy coverage', () => {
  it('defines a taxonomy entry for every failureReason the worker can store', () => {
    const storedReasons = [...collectStoredFailureReasons()].sort();

    // Guard against silently empty scans if directory layout or patterns change.
    expect(storedReasons.length).toBeGreaterThan(0);

    const missing = storedReasons.filter((reason) => !isFailureReason(reason));
    expect(missing).toEqual([]);

    for (const reason of storedReasons) {
      const info = describeFailureReason(reason);
      expect(info.reason).toBe(reason);
      expect(info.label.length).toBeGreaterThan(0);
      expect(info.description.length).toBeGreaterThan(0);
    }
  });
});
