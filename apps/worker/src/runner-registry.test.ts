import {
  assertTestDatabaseUrl,
  createDbClient,
  runSeed,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import type { SandboxRunner } from '@grader/sandbox';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkerRunnerRegistry } from './runner-registry.js';

function makeStubSandbox(): SandboxRunner {
  return {
    run: vi.fn(),
    startContainer: vi.fn(),
    runWithServer: vi.fn(),
    verifySupport: vi.fn(() => Promise.resolve()),
    removeStaleSandboxes: vi.fn(() => Promise.resolve(0)),
  };
}

describe('worker runner registration vs seeded challenges', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('registers a runner for every seeded challenge including optional go-api', async () => {
    await runSeed(db, { includeGoTasksApi: true });
    const challenges = await db.challenge.findMany({ orderBy: { repo: 'asc' } });
    expect(challenges.length).toBeGreaterThan(0);

    const registry = createWorkerRunnerRegistry({
      sandbox: makeStubSandbox(),
      harnessDir: '/tmp/unused-harness-dir',
      nodeCrudDepsImage: 'grader-node-crud-deps:1',
      nodeCrudHarnessImage: 'node:26-slim',
    });

    const missing = challenges
      .filter((c) => !registry.has(c.runnerType))
      .map((c) => `${c.repo} (${c.runnerType})`);

    expect(missing).toEqual([]);
  });
});
