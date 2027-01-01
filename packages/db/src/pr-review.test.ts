import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertTestDatabaseUrl,
  COMPARISON_CLASSES,
  computeSha256Hex,
  createDbClient,
  createPrReviewArtifact,
  createPrReviewEvaluation,
  createPrReviewLogTailArtifact,
  createPrReviewProject,
  createPrReviewRerunEvaluation,
  finishPrReviewEvaluation,
  getLatestPrReviewEvaluation,
  getPrReviewEvaluationById,
  PR_REVIEW_LIMITS,
  PrReviewValidationError,
  purgeExpiredPrReviews,
  recordPrReviewAttempt,
  recordPrReviewFindings,
  truncateAllTables,
  upsertPrReviewContributor,
  type PrismaClient,
  type SummaryCounts,
} from './index.js';

const DB_PACKAGE_DIR = resolve(__dirname, '..');
const PRISMA_BIN = resolve(DB_PACKAGE_DIR, '../../node_modules/.bin/prisma');

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const ALT_BASE_SHA = 'c'.repeat(40);
const MIGRATIONS_DIR = resolve(__dirname, '../prisma/migrations');
const PR_REVIEW_MIGRATION_DIR = '20261229133000_pr_review_mode';
const PR_REVIEW_RUN_FAILED_MIGRATION_DIR = '20261230112500_pr_review_run_failed_reason';
const PR_REVIEW_MIGRATION_DIRS = [PR_REVIEW_MIGRATION_DIR, PR_REVIEW_RUN_FAILED_MIGRATION_DIR];
const ROLLBACK_SQL_PATH = resolve(
  __dirname,
  '../prisma/rollbacks/20261229133000_pr_review_mode.sql',
);

function zeroCounts(): SummaryCounts {
  return Object.fromEntries(COMPARISON_CLASSES.map((cls) => [cls, 0])) as SummaryCounts;
}

function validConfigSource(sha = BASE_SHA) {
  return {
    ref: 'base' as const,
    sha,
    path: '.vetted/review.yml',
    sha256: '1'.repeat(64),
  };
}

function sampleComparisonPayload(evaluationId: string) {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      evaluationId,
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
    }),
    'utf8',
  );
}

function sampleTestsPayload(attemptId: string) {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      attemptId,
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
    }),
    'utf8',
  );
}

function pgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.cause?.code === 'string') return record.cause.code;
  return undefined;
}

describe('PR review mode schema, exclusivity, repository, and purge', () => {
  let db: PrismaClient;
  let testDbUrl: string;

  beforeAll(() => {
    testDbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(testDbUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function seedBaseEntities() {
    const project = await createPrReviewProject(db, {
      name: 'Example OSS Repo',
      repo: 'ExampleOrg/ExampleRepo',
      githubRepoId: 123456n,
      installationId: 789012n,
      defaultBranch: 'main',
      config: { mode: 'pr_review' },
    });
    const contributor = await upsertPrReviewContributor(db, {
      githubUserId: 42n,
      githubUsername: 'Alice',
    });
    const user = await db.user.create({
      data: {
        email: 'maintainer@example.com',
        passwordHash: 'hashed-password',
        role: 'admin',
      },
    });
    return { project, contributor, user };
  }

  it('stores githubRepoId, installationId, and lowercased contributor username', async () => {
    const { project, contributor } = await seedBaseEntities();
    expect(project.githubRepoId).toBe(123456n);
    expect(project.installationId).toBe(789012n);
    expect(contributor.githubUsername).toBe('alice');

    const nullIdsProject = await createPrReviewProject(db, {
      name: 'No IDs Yet',
      repo: 'ExampleOrg/NoIds',
      defaultBranch: 'main',
      config: {},
    });
    expect(nullIdsProject.githubRepoId).toBeNull();
    expect(nullIdsProject.installationId).toBeNull();

    await expect(
      createPrReviewProject(db, {
        name: 'Duplicate GitHub Repo ID',
        repo: 'ExampleOrg/Other',
        githubRepoId: 123456n,
        defaultBranch: 'main',
        config: {},
      }),
    ).rejects.toThrow();
  });

  it('enforces case-insensitive bidirectional repo exclusivity and preserves challenge upsert', async () => {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: 'OrgOne/ChallengeRepo',
        runnerType: 'node-crud',
        config: { a: 1 },
      },
    });

    // Existing challenge upsert with unchanged casing still succeeds.
    const upserted = await db.challenge.upsert({
      where: { repo: 'OrgOne/ChallengeRepo' },
      update: { config: { a: 2 } },
      create: {
        name: 'Node CRUD',
        repo: 'OrgOne/ChallengeRepo',
        runnerType: 'node-crud',
        config: { a: 2 },
      },
    });
    expect(upserted.id).toBe(challenge.id);

    // Case-insensitive duplicate within challenges is rejected.
    await expect(
      db.challenge.create({
        data: {
          name: 'Dup',
          repo: 'orgone/challengerepo',
          runnerType: 'node-crud',
          config: {},
        },
      }),
    ).rejects.toThrow();

    // Challenge -> PR review project collision (different casing).
    await expect(
      createPrReviewProject(db, {
        name: 'Conflict',
        repo: 'orgone/CHALLENGEREPO',
        defaultBranch: 'main',
        config: {},
      }),
    ).rejects.toThrow();

    // PR review project -> Challenge collision (different casing).
    const project = await createPrReviewProject(db, {
      name: 'OSS',
      repo: 'OrgTwo/OssRepo',
      defaultBranch: 'main',
      config: {},
    });
    await expect(
      db.challenge.create({
        data: {
          name: 'Conflict',
          repo: 'orgtwo/ossrepo',
          runnerType: 'go-api',
          config: {},
        },
      }),
    ).rejects.toThrow();

    // Casing-only update keeps the registered_repos entry intact.
    const recased = await db.challenge.update({
      where: { id: challenge.id },
      data: { repo: 'orgone/challengerepo' },
    });
    expect(recased.repo).toBe('orgone/challengerepo');
    expect(
      await db.registeredRepo.findUnique({ where: { repoLower: 'orgone/challengerepo' } }),
    ).toMatchObject({ kind: 'challenge' });

    // Conflicting rename rolls back cleanly and preserves the old registry row.
    await expect(
      db.challenge.update({
        where: { id: challenge.id },
        data: { repo: 'ORGTWO/OSSREPO' },
      }),
    ).rejects.toThrow();
    expect(
      await db.registeredRepo.findUnique({ where: { repoLower: 'orgone/challengerepo' } }),
    ).toMatchObject({ kind: 'challenge' });

    // Deleting a PR review project releases the registry entry so a challenge can claim it.
    await db.prReviewProject.delete({ where: { id: project.id } });
    const reclaimed = await db.challenge.create({
      data: {
        name: 'Reclaimed',
        repo: 'orgtwo/ossrepo',
        runnerType: 'go-api',
        config: {},
      },
    });
    expect(reclaimed.repo).toBe('orgtwo/ossrepo');

    // Truncating challenges clears only challenge rows from registered_repos.
    const keptProject = await createPrReviewProject(db, {
      name: 'Kept Review',
      repo: 'OrgThree/KeptRepo',
      defaultBranch: 'main',
      config: {},
    });
    await db.$executeRawUnsafe(`TRUNCATE TABLE "challenges" CASCADE`);
    expect(await db.registeredRepo.findMany()).toEqual([
      expect.objectContaining({ repoLower: keptProject.repo.toLowerCase(), kind: 'pr_review' }),
    ]);
  });

  it('serializes concurrent inserts of the same repo with different casing across both modes', async () => {
    for (let round = 0; round < 10; round += 1) {
      const challengeRepo = `RaceOrg/Repo-${round}`;
      const reviewRepo = `raceorg/repo-${round}`;

      const clientA = new pg.Client({ connectionString: testDbUrl });
      const clientB = new pg.Client({ connectionString: testDbUrl });
      await Promise.all([clientA.connect(), clientB.connect()]);

      try {
        const results = await Promise.allSettled([
          clientA.query(
            `INSERT INTO "challenges" ("id", "name", "repo", "runner_type", "config")
             VALUES ($1, $2, $3, $4, $5::jsonb)`,
            [randomUUID(), `Challenge ${round}`, challengeRepo, 'node-crud', '{}'],
          ),
          clientB.query(
            `INSERT INTO "pr_review_projects" ("id", "name", "repo", "default_branch", "config", "updated_at")
             VALUES ($1, $2, $3, $4, $5::jsonb, NOW())`,
            [randomUUID(), `Review ${round}`, reviewRepo, 'main', '{}'],
          ),
        ]);

        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(pgErrorCode(rejected[0]?.reason)).toBe('23505');

        const registryRows = await db.registeredRepo.findMany({
          where: { repoLower: reviewRepo },
        });
        expect(registryRows).toHaveLength(1);
      } finally {
        await Promise.all([clientA.end(), clientB.end()]);
      }
    }
  });

  it('enforces project and contributor CHECK constraints', async () => {
    const client = new pg.Client({ connectionString: testDbUrl });
    await client.connect();
    try {
      const badProjectQueries: Array<[string, unknown[]]> = [
        ['empty name', [randomUUID(), '   ', 'org/p1', null, null, 'main', '{}']],
        ['empty repo', [randomUUID(), 'P2', '   ', null, null, 'main', '{}']],
        ['repo without slash', [randomUUID(), 'P2b', 'noslash', null, null, 'main', '{}']],
        ['repo with extra slash', [randomUUID(), 'P2c', 'a/b/c', null, null, 'main', '{}']],
        ['repo with dot segment', [randomUUID(), 'P2d', './repo', null, null, 'main', '{}']],
        ['repo with dot-dot', [randomUUID(), 'P2e', 'owner/../repo', null, null, 'main', '{}']],
        ['repo with space', [randomUUID(), 'P2f', 'bad owner/repo', null, null, 'main', '{}']],
        ['empty branch', [randomUUID(), 'P3', 'org/p3', null, null, ' ', '{}']],
        ['zero github_repo_id', [randomUUID(), 'P4', 'org/p4', 0, null, 'main', '{}']],
        ['negative installation_id', [randomUUID(), 'P5', 'org/p5', null, -1, 'main', '{}']],
        ['non-object config', [randomUUID(), 'P6', 'org/p6', null, null, 'main', '[]']],
      ];
      for (const [label, params] of badProjectQueries) {
        await expect(
          client.query(
            `INSERT INTO "pr_review_projects"
             ("id", "name", "repo", "github_repo_id", "installation_id", "default_branch", "config", "updated_at")
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())`,
            params,
          ),
          label,
        ).rejects.toThrow();
      }

      // Repository layer also rejects malformed repo names.
      await expect(
        createPrReviewProject(db, {
          name: 'Bad Repo',
          repo: 'not-owner-slash-name',
          defaultBranch: 'main',
          config: {},
        }),
      ).rejects.toThrow(PrReviewValidationError);

      const badContributorQueries: Array<[string, unknown[]]> = [
        ['zero github_user_id', [randomUUID(), 0, 'bob']],
        ['uppercase username', [randomUUID(), 101, 'Bob']],
        ['empty username', [randomUUID(), 102, '   ']],
      ];
      for (const [label, params] of badContributorQueries) {
        await expect(
          client.query(
            `INSERT INTO "pr_review_contributors"
             ("id", "github_user_id", "github_username", "updated_at")
             VALUES ($1, $2, $3, NOW())`,
            params,
          ),
          label,
        ).rejects.toThrow();
      }
    } finally {
      await client.end();
    }
  });

  it('enforces evaluation CHECK constraints including approval/execution/status matrix and findingsLimitExceeded', async () => {
    const { project, contributor, user } = await seedBaseEntities();
    const now = new Date('2026-12-29T12:00:00.000Z');
    const earlier = new Date('2026-12-29T11:00:00.000Z');
    const client = new pg.Client({ connectionString: testDbUrl });
    await client.connect();

    async function insertEval(overrides: Record<string, unknown>) {
      const row: Record<string, unknown> = {
        id: randomUUID(),
        schema_version: 1,
        project_id: project.id,
        contributor_id: contributor.id,
        pr_number: 1,
        base_sha: BASE_SHA,
        head_sha: HEAD_SHA,
        run_sequence: 1,
        source: 'sandbox',
        external_run_id: null,
        provenance: 'reported_by_pr_run',
        approval_status: 'not_required',
        approved_by_user_id: null,
        approved_by_github_user_id: null,
        approved_at: null,
        rejected_at: null,
        execution_status: 'pending',
        config_source: null,
        status: null,
        incomplete_reason: null,
        unconfirmed_change: false,
        test_files_changed: false,
        changed_test_files: '[]',
        changed_test_files_total: 0,
        changed_test_files_truncated: false,
        comparisons_artifact_id: null,
        comparisons_count: 0,
        findings_limit_exceeded: false,
        summary_counts: null,
        total_duration_ms: null,
        created_at: now,
        completed_at: null,
        ...overrides,
      };
      const cols = Object.keys(row);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      return client.query(
        `INSERT INTO "pr_review_evaluations" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
        cols.map((c) => row[c]),
      );
    }

    try {
      const rejectedCases: Array<[string, Record<string, unknown>]> = [
        ['schema_version != 1', { schema_version: 2 }],
        ['pr_number = 0', { pr_number: 0 }],
        ['pr_number > 1e9', { pr_number: 1_000_000_001 }],
        ['run_sequence = 0', { run_sequence: 0 }],
        ['bad base_sha', { base_sha: 'BAD' }],
        ['bad head_sha', { head_sha: 'z'.repeat(40) }],
        ['bad external_run_id', { external_run_id: 'bad space!' }],
        ['total_duration_ms negative', { total_duration_ms: -1 }],
        ['total_duration_ms > 1500000', { total_duration_ms: 1_500_001 }],
        ['comparisons_count > 4000', { comparisons_count: 4_001 }],
        ['changed_test_files not array', { changed_test_files: '{}' }],
        [
          'changed_test_files > 100',
          {
            changed_test_files: JSON.stringify(Array.from({ length: 101 }, (_, i) => `t/${i}.js`)),
            changed_test_files_total: 101,
          },
        ],
        [
          'changed_test_files_total < length',
          { changed_test_files: '["a.js"]', changed_test_files_total: 0 },
        ],
        [
          'changed_test_files_truncated mismatch',
          {
            changed_test_files: '["a.js"]',
            changed_test_files_total: 2,
            changed_test_files_truncated: false,
          },
        ],
        ['config_source not object', { config_source: '[]' }],
        ['summary_counts not object', { summary_counts: '[]' }],
        [
          'completed_at before created_at',
          { execution_status: 'finished', status: 'completed', completed_at: earlier },
        ],
        [
          'approved_by_github_user_id <= 0',
          { approval_status: 'approved', approved_by_github_user_id: 0, approved_at: now },
        ],
        [
          'awaiting_approval + queued',
          { approval_status: 'awaiting_approval', execution_status: 'queued' },
        ],
        [
          'awaiting_approval + running',
          { approval_status: 'awaiting_approval', execution_status: 'running' },
        ],
        [
          'awaiting_approval + finished',
          {
            approval_status: 'awaiting_approval',
            execution_status: 'finished',
            status: 'completed',
            completed_at: now,
          },
        ],
        [
          'rejected + pending',
          { approval_status: 'rejected', execution_status: 'pending', rejected_at: now },
        ],
        [
          'rejected + queued',
          { approval_status: 'rejected', execution_status: 'queued', rejected_at: now },
        ],
        [
          'rejected + running',
          { approval_status: 'rejected', execution_status: 'running', rejected_at: now },
        ],
        [
          'rejected + finished',
          {
            approval_status: 'rejected',
            execution_status: 'finished',
            status: 'completed',
            completed_at: now,
            rejected_at: now,
          },
        ],
        [
          'rejected missing rejected_at',
          { approval_status: 'rejected', execution_status: 'cancelled' },
        ],
        [
          'rejected with approved_at',
          {
            approval_status: 'rejected',
            execution_status: 'cancelled',
            rejected_at: now,
            approved_at: now,
          },
        ],
        [
          'approved missing approved_at',
          { approval_status: 'approved', approved_by_user_id: user.id },
        ],
        ['approved missing both approvers', { approval_status: 'approved', approved_at: now }],
        [
          'approved with rejected_at',
          {
            approval_status: 'approved',
            approved_by_user_id: user.id,
            approved_at: now,
            rejected_at: now,
          },
        ],
        [
          'awaiting_approval with approved_at',
          { approval_status: 'awaiting_approval', approved_at: now },
        ],
        [
          'not_required with approver',
          { approval_status: 'not_required', approved_by_user_id: user.id },
        ],
        ['queued with status', { execution_status: 'queued', status: 'completed' }],
        ['running with completed_at', { execution_status: 'running', completed_at: now }],
        ['finished missing status', { execution_status: 'finished', completed_at: now }],
        ['finished missing completed_at', { execution_status: 'finished', status: 'completed' }],
        [
          'incomplete missing reason',
          { execution_status: 'finished', status: 'incomplete', completed_at: now },
        ],
        [
          'null status with incomplete_reason',
          { execution_status: 'pending', status: null, incomplete_reason: 'total_timeout' },
        ],
        [
          'completed with reason',
          {
            execution_status: 'finished',
            status: 'completed',
            incomplete_reason: 'total_timeout',
            completed_at: now,
          },
        ],
        [
          'completed with run_failed reason',
          {
            execution_status: 'finished',
            status: 'completed',
            incomplete_reason: 'run_failed',
            completed_at: now,
          },
        ],
        [
          'null status with run_failed reason',
          { execution_status: 'pending', status: null, incomplete_reason: 'run_failed' },
        ],
        [
          'infrastructure_error with reason',
          {
            execution_status: 'finished',
            status: 'infrastructure_error',
            incomplete_reason: 'total_timeout',
            completed_at: now,
          },
        ],
        [
          'completed with findings_limit_exceeded',
          {
            execution_status: 'finished',
            status: 'completed',
            findings_limit_exceeded: true,
            completed_at: now,
          },
        ],
      ];

      for (const [label, overrides] of rejectedCases) {
        await expect(insertEval(overrides), label).rejects.toThrow();
      }

      // Accepted key combinations including infrastructure_error + findings_limit_exceeded.
      await insertEval({
        pr_number: 10,
        approval_status: 'awaiting_approval',
        execution_status: 'cancelled',
      });
      await insertEval({
        pr_number: 11,
        approval_status: 'rejected',
        execution_status: 'cancelled',
        rejected_at: now,
      });
      await insertEval({
        pr_number: 12,
        approval_status: 'approved',
        approved_by_user_id: user.id,
        approved_at: now,
        execution_status: 'finished',
        status: 'infrastructure_error',
        findings_limit_exceeded: true,
        completed_at: now,
      });
      await insertEval({
        pr_number: 13,
        approval_status: 'approved',
        approved_by_github_user_id: 999n,
        approved_at: now,
        execution_status: 'finished',
        status: 'incomplete',
        incomplete_reason: 'findings_limit_exceeded',
        findings_limit_exceeded: true,
        completed_at: now,
      });
      await insertEval({
        pr_number: 14,
        approval_status: 'approved',
        approved_by_github_user_id: 999n,
        approved_at: now,
        execution_status: 'cancelled',
      });
      await insertEval({
        pr_number: 15,
        approval_status: 'not_required',
        execution_status: 'finished',
        status: 'incomplete',
        incomplete_reason: 'run_failed',
        completed_at: now,
      });

      // Prisma repository path also persists an incomplete evaluation with run_failed.
      const runFailedEval = await createPrReviewEvaluation(db, {
        projectId: project.id,
        contributorId: contributor.id,
        prNumber: 16,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
        executionStatus: 'running',
      });
      const finishedRunFailed = await finishPrReviewEvaluation(db, {
        evaluationId: runFailedEval.id,
        configSource: validConfigSource(),
        status: 'incomplete',
        incompleteReason: 'run_failed',
        unconfirmedChange: false,
        testFilesChanged: false,
        changedTestFiles: [],
        changedTestFilesTotal: 0,
        changedTestFilesTruncated: false,
        comparisonsCount: 0,
        findingsLimitExceeded: false,
        summaryCounts: zeroCounts(),
        totalDurationMs: 1000,
        completedAt: new Date(runFailedEval.createdAt.getTime() + 1000),
      });
      expect(finishedRunFailed.status).toBe('incomplete');
      expect(finishedRunFailed.incompleteReason).toBe('run_failed');
    } finally {
      await client.end();
    }
  });

  it('enforces attempt, finding, artifact, and cross-evaluation FK constraints', async () => {
    const { project, contributor } = await seedBaseEntities();
    const evalA = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 1,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });
    const evalB = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 2,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });

    const client = new pg.Client({ connectionString: testDbUrl });
    await client.connect();
    const t0 = new Date('2026-12-29T12:00:00.000Z');
    const t1 = new Date('2026-12-29T12:00:10.000Z');

    async function insertAttempt(overrides: Record<string, unknown>) {
      const row: Record<string, unknown> = {
        id: randomUUID(),
        evaluation_id: evalA.id,
        target: 'base',
        commit_sha: BASE_SHA,
        attempt_number: 1,
        command_id: 'unit-tests',
        runner: 'go-test',
        status: 'completed',
        ignored_for_reduction: false,
        exit_code: 0,
        duration_ms: 1000,
        output_bytes: 100,
        output_truncated: false,
        tests_limit_exceeded: false,
        duplicate_test_ids: false,
        duplicate_test_count: 0,
        tests_count: 0,
        tests_artifact_id: null,
        log_tail_artifact_id: null,
        incomplete_reason: null,
        started_at: t0,
        finished_at: t1,
        ...overrides,
      };
      const cols = Object.keys(row);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      return client.query(
        `INSERT INTO "pr_review_attempts" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`,
        cols.map((c) => row[c]),
      );
    }

    try {
      const badAttempts: Array<[string, Record<string, unknown>]> = [
        ['bad commit_sha', { commit_sha: 'xyz' }],
        ['attempt_number = 3', { attempt_number: 3 }],
        ['bad command_id', { command_id: 'BAD CMD' }],
        ['exit_code = -2', { exit_code: -2 }],
        ['exit_code = 256', { exit_code: 256 }],
        ['duration_ms > 300000', { duration_ms: 300_001 }],
        ['output_bytes > 16 MiB', { output_bytes: 16_777_217 }],
        ['tests_count > 2000', { tests_count: 2_001 }],
        ['duplicate_test_count negative', { duplicate_test_count: -1 }],
        ['duplicate_test_ids mismatch', { duplicate_test_ids: false, duplicate_test_count: 1 }],
        ['output_truncated with completed', { output_truncated: true, status: 'completed' }],
        [
          'tests_limit_exceeded with completed',
          { tests_limit_exceeded: true, status: 'completed' },
        ],
        [
          'ignored_for_reduction with completed',
          { ignored_for_reduction: true, status: 'completed' },
        ],
        ['incomplete missing reason', { status: 'incomplete', incomplete_reason: null }],
        ['completed with reason', { status: 'completed', incomplete_reason: 'invalid_report' }],
        ['finished_at before started_at', { finished_at: new Date('2026-12-29T11:59:59.000Z') }],
      ];
      for (const [label, overrides] of badAttempts) {
        await expect(insertAttempt(overrides), label).rejects.toThrow();
      }

      // Higher-priority non-completed failure statuses accept limit flags.
      await insertAttempt({
        command_id: 'oom-cmd',
        status: 'oom_killed',
        output_truncated: true,
        tests_limit_exceeded: true,
      });

      // Artifact checks (including 64 KiB log tail cap and exact byte matching).
      const validBuf = Buffer.from('ok', 'utf8');
      const validSha = computeSha256Hex(validBuf);
      const badArtifacts: Array<[string, unknown[]]> = [
        ['bad sha256', [randomUUID(), evalA.id, 'attempt_log_tail', validBuf, 'bad', 2]],
        [
          'zero bytes',
          [
            randomUUID(),
            evalA.id,
            'attempt_log_tail',
            Buffer.alloc(0),
            computeSha256Hex(Buffer.alloc(0)),
            0,
          ],
        ],
        ['bytes mismatch', [randomUUID(), evalA.id, 'attempt_log_tail', validBuf, validSha, 3]],
        [
          'log tail > 64 KiB',
          [
            randomUUID(),
            evalA.id,
            'attempt_log_tail',
            Buffer.alloc(PR_REVIEW_LIMITS.maxLogTailBytes + 1, 'a'),
            'a'.repeat(64),
            PR_REVIEW_LIMITS.maxLogTailBytes + 1,
          ],
        ],
        [
          'comparison_list > 4 MiB',
          [
            randomUUID(),
            evalA.id,
            'comparison_list',
            Buffer.alloc(PR_REVIEW_LIMITS.maxComparisonListBytes + 1, 'a'),
            'a'.repeat(64),
            PR_REVIEW_LIMITS.maxComparisonListBytes + 1,
          ],
        ],
        [
          'attempt_tests > 5 MiB',
          [
            randomUUID(),
            evalA.id,
            'attempt_tests',
            Buffer.alloc(PR_REVIEW_LIMITS.maxAttemptTestsBytes + 1, 'a'),
            'a'.repeat(64),
            PR_REVIEW_LIMITS.maxAttemptTestsBytes + 1,
          ],
        ],
      ];
      for (const [label, params] of badArtifacts) {
        await expect(
          client.query(
            `INSERT INTO "pr_review_artifacts" ("id", "evaluation_id", "kind", "payload", "sha256", "bytes")
             VALUES ($1, $2, $3, $4, $5, $6)`,
            params,
          ),
          label,
        ).rejects.toThrow();
      }

      // 64 KiB log tail is accepted via createPrReviewLogTailArtifact.
      const maxTail = 'z'.repeat(PR_REVIEW_LIMITS.maxLogTailBytes);
      const evalBLogTail = await createPrReviewLogTailArtifact(db, {
        evaluationId: evalB.id,
        rawLog: maxTail,
      });
      expect(evalBLogTail?.bytes).toBe(65_536);

      // Direct storage of attempt_log_tail via createPrReviewArtifact is rejected.
      await expect(
        createPrReviewArtifact(db, {
          evaluationId: evalB.id,
          kind: 'attempt_log_tail' as unknown as 'attempt_tests',
          payload: Buffer.from('raw', 'utf8'),
        }),
      ).rejects.toThrow(PrReviewValidationError);

      // Empty log tail after sanitization returns null without inserting.
      expect(
        await createPrReviewLogTailArtifact(db, {
          evaluationId: evalB.id,
          rawLog: '\u001b[31m\u202E\u001b[0m',
        }),
      ).toBeNull();

      // Composite FK rejects linking evalA's attempt to evalB's artifact.
      await expect(
        insertAttempt({
          command_id: 'cross-eval',
          log_tail_artifact_id: evalBLogTail!.id,
        }),
      ).rejects.toThrow();

      // Findings checks + partial unique index for aggregated rules.
      const evItems: unknown[] = [
        {
          kind: 'test_id',
          sha: HEAD_SHA,
          path: 'test/a.test.js',
          pathTruncated: false,
          startLine: 1,
          endLine: 2,
          commandId: 'unit-tests',
          exitCode: 1,
          testId: 'test-a-0123456789ab',
          excerpt: 'boom',
          excerptTruncated: false,
        },
      ];
      const ev = JSON.stringify(evItems);
      const badFindings: Array<[string, Record<string, unknown>]> = [
        ['bad finding_key', { finding_key: 'BAD KEY' }],
        ['bad rule_id', { rule_id: 'BAD RULE' }],
        ['empty title', { title: '' }],
        ['title > 120 bytes', { title: 't'.repeat(121) }],
        ['empty message', { message: '' }],
        ['message > 1024 bytes', { message: 'm'.repeat(1025) }],
        ['evidence empty', { evidence: '[]', total_count: 1 }],
        [
          'evidence > 5',
          {
            evidence: JSON.stringify(Array.from({ length: 6 }, () => evItems[0])),
            total_count: 6,
          },
        ],
        ['total_count < length', { total_count: 0 }],
        ['evidence_truncated mismatch', { total_count: 2, evidence_truncated: false }],
      ];
      for (const [label, overrides] of badFindings) {
        const row: Record<string, unknown> = {
          id: randomUUID(),
          evaluation_id: evalA.id,
          finding_key: 'f-0123456789ab',
          category: 'test_regression',
          severity: 'high',
          rule_id: 'test.new_failure',
          title: 'Title',
          title_truncated: false,
          message: 'Message',
          message_truncated: false,
          total_count: 1,
          evidence_truncated: false,
          provenance: 'reported_by_pr_run',
          evidence: ev,
          ...overrides,
        };
        const cols = Object.keys(row);
        await expect(
          client.query(
            `INSERT INTO "pr_review_findings" (${cols.map((c) => `"${c}"`).join(', ')})
             VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
            cols.map((c) => row[c]),
          ),
          label,
        ).rejects.toThrow();
      }

      // Duplicate aggregated rule_id rejected; duplicate non-aggregated rule_id allowed.
      const baseFinding = {
        category: 'test_regression' as const,
        severity: 'high' as const,
        ruleId: 'test.new_failure',
        title: 'Failure',
        message: 'Failed.',
        totalCount: 1,
        provenance: 'reported_by_pr_run' as const,
        evidence: evItems,
      };
      await recordPrReviewFindings(db, evalA.id, [
        { ...baseFinding, findingKey: 'f-cd211354672b' },
      ]);
      await expect(
        recordPrReviewFindings(db, evalA.id, [{ ...baseFinding, findingKey: 'f-cd211354672b' }]),
      ).rejects.toThrow();

      const staticFindings = await recordPrReviewFindings(db, evalA.id, [
        {
          ...baseFinding,
          category: 'static_analysis',
          ruleId: 'lint.no-eval',
          findingKey: 'f-333333333333',
        },
        {
          ...baseFinding,
          category: 'static_analysis',
          ruleId: 'lint.no-eval',
          findingKey: 'f-444444444444',
        },
      ]);
      expect(staticFindings).toHaveLength(2);
    } finally {
      await client.end();
    }
  });

  it('supports baseSha changes, sequential re-runs, and full artifact round-trip', async () => {
    const { project, contributor } = await seedBaseEntities();
    const eval1 = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });

    // Duplicate intake at runSequence = 1 is rejected.
    await expect(
      createPrReviewEvaluation(db, {
        projectId: project.id,
        contributorId: contributor.id,
        prNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
      }),
    ).rejects.toThrow();

    // Base SHA change starts at runSequence = 1 without overwriting eval1.
    const movedBaseEval = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 17,
      baseSha: ALT_BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
    });
    expect(movedBaseEval.runSequence).toBe(1);

    // Concurrent re-runs get distinct sequential runSequence numbers.
    const [rerunA, rerunB] = await Promise.all([
      createPrReviewRerunEvaluation(db, {
        projectId: project.id,
        contributorId: contributor.id,
        prNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
      }),
      createPrReviewRerunEvaluation(db, {
        projectId: project.id,
        contributorId: contributor.id,
        prNumber: 17,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
      }),
    ]);
    expect([rerunA.runSequence, rerunB.runSequence].sort()).toEqual([2, 3]);

    // Store attempt_tests, attempt_log_tail, and comparison_list artifacts.
    const attemptId = randomUUID();
    const testsBuf = sampleTestsPayload(attemptId);
    const testsArtifact = await createPrReviewArtifact(db, {
      evaluationId: eval1.id,
      kind: 'attempt_tests',
      payload: testsBuf,
    });
    const logTailArtifact = await createPrReviewLogTailArtifact(db, {
      evaluationId: eval1.id,
      rawLog: '\u001b[31mghp_1234567890abcdefghijklmnopqrstuvwx\u001b[0m\r\ntest output tail\n',
    });
    expect(logTailArtifact).not.toBeNull();
    const storedTail = Buffer.from(logTailArtifact!.payload).toString('utf8');
    expect(storedTail).not.toContain('ghp_1234567890');
    expect(storedTail).not.toContain('\u001b');
    expect(storedTail).not.toContain('\r');
    expect(storedTail).toContain('[REDACTED]');

    await expect(
      recordPrReviewAttempt(db, {
        evaluationId: eval1.id,
        target: 'base',
        commitSha: HEAD_SHA, // mismatched
        attemptNumber: 1,
        commandId: 'go-unit',
        runner: 'go_test',
        status: 'completed',
        durationMs: 1000,
        outputBytes: 100,
        startedAt: new Date('2026-12-29T10:00:00Z'),
        finishedAt: new Date('2026-12-29T10:00:01Z'),
      }),
    ).rejects.toThrow(PrReviewValidationError);

    await recordPrReviewAttempt(db, {
      id: attemptId,
      evaluationId: eval1.id,
      target: 'base',
      commitSha: BASE_SHA,
      attemptNumber: 1,
      commandId: 'go-unit',
      runner: 'go_test',
      status: 'completed',
      exitCode: 0,
      durationMs: 1000,
      outputBytes: logTailArtifact!.bytes,
      testsCount: 1,
      testsArtifactId: testsArtifact.id,
      logTailArtifactId: logTailArtifact!.id,
      startedAt: new Date('2026-12-29T10:00:00Z'),
      finishedAt: new Date('2026-12-29T10:00:01Z'),
    });

    const compBuf = sampleComparisonPayload(eval1.id);
    const compArtifact = await createPrReviewArtifact(db, {
      evaluationId: eval1.id,
      kind: 'comparison_list',
      payload: compBuf,
    });

    const completedAt = new Date(eval1.createdAt.getTime() + 2_000);
    await expect(
      finishPrReviewEvaluation(db, {
        evaluationId: eval1.id,
        configSource: validConfigSource(),
        status: 'completed',
        unconfirmedChange: false,
        testFilesChanged: false,
        changedTestFiles: [],
        changedTestFilesTotal: 0,
        changedTestFilesTruncated: false,
        comparisonsArtifactId: compArtifact.id,
        comparisonsCount: 1,
        findingsLimitExceeded: false,
        summaryCounts: { ...zeroCounts(), added: 1 }, // mismatch with artifact
        totalDurationMs: 2000,
        completedAt,
      }),
    ).rejects.toThrow(PrReviewValidationError);

    const finished = await finishPrReviewEvaluation(db, {
      evaluationId: eval1.id,
      configSource: validConfigSource(),
      status: 'completed',
      unconfirmedChange: false,
      testFilesChanged: false,
      changedTestFiles: [],
      changedTestFilesTotal: 0,
      changedTestFilesTruncated: false,
      comparisonsArtifactId: compArtifact.id,
      comparisonsCount: 1,
      findingsLimitExceeded: false,
      summaryCounts: { ...zeroCounts(), unchanged_pass: 1 },
      totalDurationMs: 2000,
      completedAt,
    });
    expect(finished.status).toBe('completed');

    const loaded = await getPrReviewEvaluationById(db, eval1.id);
    expect(loaded?.attempts).toHaveLength(1);
    expect(loaded?.attempts[0]?.logTailArtifactId).toBe(logTailArtifact!.id);

    const latest = await getLatestPrReviewEvaluation(db, {
      projectId: project.id,
      prNumber: 17,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    });
    expect(latest?.runSequence).toBe(3);
  });

  it('rejects wrong artifact kinds and mismatched attemptId or evaluationId in repository functions', async () => {
    const { project, contributor } = await seedBaseEntities();
    const evalA = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 30,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });
    const evalB = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 31,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });

    // createPrReviewArtifact rejects comparison_list with mismatched payload evaluationId.
    await expect(
      createPrReviewArtifact(db, {
        evaluationId: evalA.id,
        kind: 'comparison_list',
        payload: sampleComparisonPayload(evalB.id),
      }),
    ).rejects.toThrow(PrReviewValidationError);

    const attemptId = randomUUID();
    const wrongAttemptId = randomUUID();
    const evalATests = await createPrReviewArtifact(db, {
      evaluationId: evalA.id,
      kind: 'attempt_tests',
      payload: sampleTestsPayload(attemptId),
    });
    const evalBTests = await createPrReviewArtifact(db, {
      evaluationId: evalB.id,
      kind: 'attempt_tests',
      payload: sampleTestsPayload(attemptId),
    });
    const evalALogTail = await createPrReviewLogTailArtifact(db, {
      evaluationId: evalA.id,
      rawLog: 'evalA log',
    });
    const evalBLogTail = await createPrReviewLogTailArtifact(db, {
      evaluationId: evalB.id,
      rawLog: 'evalB log',
    });
    const evalAComp = await createPrReviewArtifact(db, {
      evaluationId: evalA.id,
      kind: 'comparison_list',
      payload: sampleComparisonPayload(evalA.id),
    });
    const evalBComp = await createPrReviewArtifact(db, {
      evaluationId: evalB.id,
      kind: 'comparison_list',
      payload: sampleComparisonPayload(evalB.id),
    });

    const baseAttempt = {
      evaluationId: evalA.id,
      target: 'base' as const,
      commitSha: BASE_SHA,
      attemptNumber: 1,
      commandId: 'unit-tests',
      runner: 'go_test' as const,
      status: 'completed' as const,
      durationMs: 100,
      outputBytes: 10,
      startedAt: new Date('2026-12-29T10:00:00Z'),
      finishedAt: new Date('2026-12-29T10:00:01Z'),
    };

    // Wrong kind for testsArtifactId and logTailArtifactId.
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        id: attemptId,
        testsArtifactId: evalALogTail!.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        id: attemptId,
        testsArtifactId: evalAComp.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        logTailArtifactId: evalATests.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        logTailArtifactId: evalAComp.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);

    // Different evaluationId for testsArtifactId and logTailArtifactId.
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        id: attemptId,
        testsArtifactId: evalBTests.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        logTailArtifactId: evalBLogTail!.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);

    // Missing or mismatched attemptId inside attempt_tests payload.
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        testsArtifactId: evalATests.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      recordPrReviewAttempt(db, {
        ...baseAttempt,
        id: wrongAttemptId,
        testsArtifactId: evalATests.id,
      }),
    ).rejects.toThrow(PrReviewValidationError);

    const baseFinish = {
      evaluationId: evalA.id,
      configSource: validConfigSource(),
      status: 'completed' as const,
      unconfirmedChange: false,
      testFilesChanged: false,
      changedTestFiles: [],
      changedTestFilesTotal: 0,
      changedTestFilesTruncated: false,
      comparisonsCount: 1,
      findingsLimitExceeded: false,
      summaryCounts: { ...zeroCounts(), unchanged_pass: 1 },
      totalDurationMs: 1000,
      completedAt: new Date(evalA.createdAt.getTime() + 1000),
    };

    // Wrong kind and different evaluationId (row) for comparisonsArtifactId.
    await expect(
      finishPrReviewEvaluation(db, { ...baseFinish, comparisonsArtifactId: evalATests.id }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      finishPrReviewEvaluation(db, { ...baseFinish, comparisonsArtifactId: evalALogTail!.id }),
    ).rejects.toThrow(PrReviewValidationError);
    await expect(
      finishPrReviewEvaluation(db, { ...baseFinish, comparisonsArtifactId: evalBComp.id }),
    ).rejects.toThrow(PrReviewValidationError);

    // Different evaluationId inside comparison_list payload (even when DB column matches).
    const badJsonPayload = sampleComparisonPayload(evalB.id);
    const badJsonArtifact = await db.prReviewArtifact.create({
      data: {
        evaluationId: evalA.id,
        kind: 'comparison_list',
        payload: badJsonPayload,
        sha256: computeSha256Hex(badJsonPayload),
        bytes: badJsonPayload.byteLength,
      },
    });
    await expect(
      finishPrReviewEvaluation(db, { ...baseFinish, comparisonsArtifactId: badJsonArtifact.id }),
    ).rejects.toThrow(PrReviewValidationError);
  });

  it('enforces the 200 findings limit (including cumulative and concurrent inserts) and the 2 MiB summary limit', async () => {
    const { project, contributor } = await seedBaseEntities();
    const evaluation = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 40,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });

    const makeFinding = (idx: number) => ({
      findingKey: `f-${String(idx).padStart(12, '0')}`,
      category: 'static_analysis' as const,
      severity: 'low' as const,
      ruleId: `lint.rule-${idx}`,
      title: `Finding ${idx}`,
      message: `Message ${idx}`,
      totalCount: 1,
      provenance: 'reported_by_pr_run' as const,
      evidence: [
        {
          kind: 'diff_path',
          sha: HEAD_SHA,
          path: 'src/index.ts',
          pathTruncated: false,
          excerptTruncated: false,
        },
      ],
    });

    // Reject 201 findings in a single call.
    await expect(
      recordPrReviewFindings(
        db,
        evaluation.id,
        Array.from({ length: PR_REVIEW_LIMITS.maxFindings + 1 }, (_, i) => makeFinding(i)),
      ),
    ).rejects.toThrow(PrReviewValidationError);

    // Concurrent batches of 150 + 60: only one succeeds due to advisory lock.
    const concurrentResults = await Promise.allSettled([
      recordPrReviewFindings(
        db,
        evaluation.id,
        Array.from({ length: 150 }, (_, i) => makeFinding(i)),
      ),
      recordPrReviewFindings(
        db,
        evaluation.id,
        Array.from({ length: 60 }, (_, i) => makeFinding(1000 + i)),
      ),
    ]);
    expect(concurrentResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(concurrentResults.filter((r) => r.status === 'rejected')).toHaveLength(1);

    // Fill up to exactly 200, then confirm finding #201 is rejected.
    const currentCount = await db.prReviewFinding.count({ where: { evaluationId: evaluation.id } });
    const remaining = PR_REVIEW_LIMITS.maxFindings - currentCount;
    await recordPrReviewFindings(
      db,
      evaluation.id,
      Array.from({ length: remaining }, (_, i) => makeFinding(2000 + i)),
    );
    await expect(recordPrReviewFindings(db, evaluation.id, [makeFinding(9999)])).rejects.toThrow(
      PrReviewValidationError,
    );

    // Oversized EvaluationSummary (> 2 MiB) is rejected by finishPrReviewEvaluation.
    const oversizedEval = await createPrReviewEvaluation(db, {
      projectId: project.id,
      contributorId: contributor.id,
      prNumber: 41,
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      source: 'sandbox',
      approvalStatus: 'not_required',
      executionStatus: 'running',
    });
    await db.prReviewFinding.create({
      data: {
        evaluationId: oversizedEval.id,
        findingKey: 'f-oversized001',
        category: 'static_analysis',
        severity: 'low',
        ruleId: 'lint.big',
        title: 'Oversized evidence',
        message: 'Exceeds 2 MiB summary cap.',
        totalCount: 1,
        evidenceTruncated: false,
        provenance: 'reported_by_pr_run',
        evidence: [
          {
            kind: 'diff_path',
            sha: HEAD_SHA,
            path: 'src/index.ts',
            pathTruncated: false,
            excerpt: 'x'.repeat(PR_REVIEW_LIMITS.maxEvaluationSummaryBytes),
            excerptTruncated: false,
          },
        ],
      },
    });
    await expect(
      finishPrReviewEvaluation(db, {
        evaluationId: oversizedEval.id,
        configSource: validConfigSource(),
        status: 'completed',
        unconfirmedChange: false,
        testFilesChanged: false,
        changedTestFiles: [],
        changedTestFilesTotal: 0,
        changedTestFilesTruncated: false,
        comparisonsCount: 0,
        findingsLimitExceeded: false,
        summaryCounts: zeroCounts(),
        totalDurationMs: 1000,
        completedAt: new Date(oversizedEval.createdAt.getTime() + 1000),
      }),
    ).rejects.toThrow(PrReviewValidationError);
  });

  it('purges expired inactive evaluations with artifacts and log tails while skipping queued and running', async () => {
    const { project, user } = await seedBaseEntities();
    const expiredContributor = await upsertPrReviewContributor(db, {
      githubUserId: 201n,
      githubUsername: 'expired-only-contributor',
    });
    const activeContributor = await upsertPrReviewContributor(db, {
      githubUserId: 202n,
      githubUsername: 'active-contributor',
    });

    const oldDate = new Date('2026-08-01T00:00:00.000Z');
    const recentDate = new Date('2026-12-20T00:00:00.000Z');
    const now = new Date('2026-12-29T00:00:00.000Z');

    // Expired finished evaluation (with tests, comparison, log tail, and finding).
    const expiredEval = await db.prReviewEvaluation.create({
      data: {
        projectId: project.id,
        contributorId: expiredContributor.id,
        prNumber: 1,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
        executionStatus: 'finished',
        status: 'completed',
        createdAt: oldDate,
        completedAt: oldDate,
      },
    });
    const expAttemptId = randomUUID();
    const expTests = await createPrReviewArtifact(db, {
      evaluationId: expiredEval.id,
      kind: 'attempt_tests',
      payload: sampleTestsPayload(expAttemptId),
    });
    const expLog = await createPrReviewLogTailArtifact(db, {
      evaluationId: expiredEval.id,
      rawLog: 'old redacted tail',
    });
    const expComp = await createPrReviewArtifact(db, {
      evaluationId: expiredEval.id,
      kind: 'comparison_list',
      payload: sampleComparisonPayload(expiredEval.id),
    });
    await db.prReviewEvaluation.update({
      where: { id: expiredEval.id },
      data: { comparisonsArtifactId: expComp.id, comparisonsCount: 1 },
    });
    await recordPrReviewAttempt(db, {
      id: expAttemptId,
      evaluationId: expiredEval.id,
      target: 'base',
      commitSha: BASE_SHA,
      attemptNumber: 1,
      commandId: 'unit',
      runner: 'go_test',
      status: 'completed',
      durationMs: 500,
      outputBytes: 17,
      testsCount: 1,
      testsArtifactId: expTests.id,
      logTailArtifactId: expLog!.id,
      startedAt: oldDate,
      finishedAt: oldDate,
    });
    await recordPrReviewFindings(db, expiredEval.id, [
      {
        findingKey: 'f-aa25fa7048c8',
        category: 'test_modified',
        severity: 'info',
        ruleId: 'diff.tests_modified',
        title: 'Tests modified',
        message: 'PR touched 1 test file.',
        totalCount: 1,
        provenance: 'diff_analysis',
        evidence: [
          {
            kind: 'diff_path',
            sha: HEAD_SHA,
            path: 'test/a.test.js',
            pathTruncated: false,
            excerptTruncated: false,
          },
        ],
      },
    ]);

    // Expired cancelled evaluation.
    const cancelledEval = await db.prReviewEvaluation.create({
      data: {
        projectId: project.id,
        contributorId: expiredContributor.id,
        prNumber: 2,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'rejected',
        executionStatus: 'cancelled',
        rejectedAt: oldDate,
        createdAt: oldDate,
      },
    });

    // Expired queued and running evaluations MUST be skipped.
    const queuedEval = await db.prReviewEvaluation.create({
      data: {
        projectId: project.id,
        contributorId: activeContributor.id,
        prNumber: 3,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
        executionStatus: 'queued',
        createdAt: oldDate,
      },
    });
    const runningEval = await db.prReviewEvaluation.create({
      data: {
        projectId: project.id,
        contributorId: activeContributor.id,
        prNumber: 4,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
        executionStatus: 'running',
        createdAt: oldDate,
      },
    });

    // Recent finished evaluation must remain.
    const recentEval = await db.prReviewEvaluation.create({
      data: {
        projectId: project.id,
        contributorId: activeContributor.id,
        prNumber: 5,
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        source: 'sandbox',
        approvalStatus: 'not_required',
        executionStatus: 'finished',
        status: 'completed',
        createdAt: recentDate,
        completedAt: recentDate,
      },
    });

    const result = await purgeExpiredPrReviews({
      db,
      retentionDays: 90,
      actorUserId: user.id,
      now: () => now,
    });

    expect(result.deletedEvaluations).toBe(2);
    expect(result.deletedAttempts).toBe(1);
    expect(result.deletedFindings).toBe(1);
    expect(result.deletedArtifacts).toBe(3);
    expect(result.deletedContributors).toBe(1);
    expect(result.skippedActive).toBe(2);

    expect(await db.prReviewEvaluation.findUnique({ where: { id: expiredEval.id } })).toBeNull();
    expect(await db.prReviewEvaluation.findUnique({ where: { id: cancelledEval.id } })).toBeNull();
    expect(await db.prReviewEvaluation.findUnique({ where: { id: queuedEval.id } })).not.toBeNull();
    expect(
      await db.prReviewEvaluation.findUnique({ where: { id: runningEval.id } }),
    ).not.toBeNull();
    expect(await db.prReviewEvaluation.findUnique({ where: { id: recentEval.id } })).not.toBeNull();
    expect(
      await db.prReviewContributor.findUnique({ where: { id: expiredContributor.id } }),
    ).toBeNull();
    expect(
      await db.prReviewContributor.findUnique({ where: { id: activeContributor.id } }),
    ).not.toBeNull();
    expect(await db.prReviewProject.findUnique({ where: { id: project.id } })).not.toBeNull();
    expect(
      await db.registeredRepo.findUnique({ where: { repoLower: project.repo.toLowerCase() } }),
    ).not.toBeNull();

    const auditLogs = await db.auditLog.findMany({
      where: { action: 'pr_review.retention.purge' },
    });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.userId).toBe(user.id);
    expect(auditLogs[0]?.target).toBe(
      'evaluations=2,attempts=1,findings=1,artifacts=3,contributors=1,skippedActive=2',
    );
    expect(auditLogs[0]?.target).not.toContain('expired-only-contributor');
  });
});

describe('PR review migration preflight, existing data, rollback, and reapply', () => {
  let adminUrl: string;
  let baseUrl: URL;
  const createdDbs: string[] = [];

  beforeAll(() => {
    const testUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    baseUrl = new URL(testUrl);
    const admin = new URL(testUrl);
    admin.pathname = '/postgres';
    adminUrl = admin.toString();
  });

  afterAll(async () => {
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      for (const dbName of createdDbs) {
        await adminClient.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      }
    } finally {
      await adminClient.end();
    }
  });

  async function createTempTestDb(prefix: string): Promise<string> {
    const dbName = `${prefix}_${randomUUID().slice(0, 8)}_test`;
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await adminClient.end();
    }
    createdDbs.push(dbName);
    const url = new URL(baseUrl.toString());
    url.pathname = `/${dbName}`;
    return url.toString();
  }

  async function applyPrePrReviewMigrations(client: pg.Client): Promise<void> {
    const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name < PR_REVIEW_MIGRATION_DIR)
      .map((entry) => entry.name)
      .sort();

    for (const dir of dirs) {
      const sql = readFileSync(resolve(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf8');
      await client.query(sql);
    }
  }

  it('aborts preflight cleanly when challenges already contain case-insensitive duplicates', async () => {
    const url = await createTempTestDb('pr_review_preflight');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await applyPrePrReviewMigrations(client);
      await client.query(
        `INSERT INTO "challenges" ("id", "name", "repo", "runner_type", "config") VALUES
         ($1, 'Upper', 'DupeOrg/DupeRepo', 'node-crud', '{}'),
         ($2, 'Lower', 'dupeorg/duperepo', 'node-crud', '{}')`,
        [randomUUID(), randomUUID()],
      );

      const migrationSql = readFileSync(
        resolve(MIGRATIONS_DIR, PR_REVIEW_MIGRATION_DIR, 'migration.sql'),
        'utf8',
      );
      await client.query('BEGIN');
      await expect(client.query(migrationSql)).rejects.toThrow(/dupeorg\/duperepo/i);
      await client.query('ROLLBACK');

      // No PR review tables were created and both challenge rows remain intact.
      const tableCheck = await client.query<{ tbl: string | null }>(
        `SELECT to_regclass('public.registered_repos') AS tbl`,
      );
      expect(tableCheck.rows[0]?.tbl).toBeNull();
      const countRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "challenges"`,
      );
      expect(countRes.rows[0]?.cnt).toBe(2);
    } finally {
      await client.end();
    }
  });

  it('migrates existing challenge data, rolls back cleanly, and reapplies cleanly', async () => {
    const url = await createTempTestDb('pr_review_lifecycle');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await applyPrePrReviewMigrations(client);
      const challengeId = randomUUID();
      await client.query(
        `INSERT INTO "challenges" ("id", "name", "repo", "runner_type", "config")
         VALUES ($1, 'Existing Challenge', 'LegacyOrg/LegacyRepo', 'go-api', '{"testSuite":"go-tasks-api"}'::jsonb)`,
        [challengeId],
      );

      const migrationSql = readFileSync(
        resolve(MIGRATIONS_DIR, PR_REVIEW_MIGRATION_DIR, 'migration.sql'),
        'utf8',
      );
      const rollbackSql = readFileSync(ROLLBACK_SQL_PATH, 'utf8');

      // Apply migration on top of existing challenge data.
      await client.query(migrationSql);
      const backfilled = await client.query(`SELECT "repo_lower", "kind" FROM "registered_repos"`);
      expect(backfilled.rows).toEqual([{ repo_lower: 'legacyorg/legacyrepo', kind: 'challenge' }]);

      // Pre-existing challenge blocks a case-variant PR review project.
      await expect(
        client.query(
          `INSERT INTO "pr_review_projects" ("id", "name", "repo", "default_branch", "config", "updated_at")
           VALUES ($1, 'Conflict', 'legacyorg/legacyrepo', 'main', '{}'::jsonb, NOW())`,
          [randomUUID()],
        ),
      ).rejects.toThrow();

      // Roll back and confirm challenge data survives and new tables are gone.
      await client.query(
        `CREATE TABLE IF NOT EXISTS "_prisma_migrations" ("migration_name" TEXT PRIMARY KEY)`,
      );
      await client.query(
        `INSERT INTO "_prisma_migrations" ("migration_name") VALUES ($1) ON CONFLICT DO NOTHING`,
        [PR_REVIEW_MIGRATION_DIR],
      );
      await client.query(rollbackSql);
      const afterRollback = await client.query<{ eval_tbl: string | null; reg_tbl: string | null }>(
        `SELECT to_regclass('public.pr_review_evaluations') AS eval_tbl,
                to_regclass('public.registered_repos') AS reg_tbl`,
      );
      expect(afterRollback.rows[0]?.eval_tbl).toBeNull();
      expect(afterRollback.rows[0]?.reg_tbl).toBeNull();
      const migRowAfterRollback = await client.query(
        `SELECT "migration_name" FROM "_prisma_migrations" WHERE "migration_name" = $1`,
        [PR_REVIEW_MIGRATION_DIR],
      );
      expect(migRowAfterRollback.rows).toHaveLength(0);
      const challengeCheck = await client.query(`SELECT "id", "repo" FROM "challenges"`);
      expect(challengeCheck.rows).toEqual([{ id: challengeId, repo: 'LegacyOrg/LegacyRepo' }]);

      // Re-apply migration cleanly and confirm backfill & exclusivity still hold.
      await client.query(migrationSql);
      const adapter = new PrismaPg({ connectionString: url });
      expect(adapter).toBeDefined();
      const rebackfilled = await client.query(
        `SELECT "repo_lower", "kind" FROM "registered_repos"`,
      );
      expect(rebackfilled.rows).toEqual([
        { repo_lower: 'legacyorg/legacyrepo', kind: 'challenge' },
      ]);
    } finally {
      await client.end();
    }
  });

  it('supports prisma migrate deploy, rollback deleting _prisma_migrations row, and prisma migrate deploy again', async () => {
    const url = await createTempTestDb('pr_review_prisma_lifecycle');
    const prismaEnv = { ...process.env, DATABASE_URL: url };
    const runMigrateDeploy = () =>
      execFileSync(PRISMA_BIN, ['migrate', 'deploy'], {
        cwd: DB_PACKAGE_DIR,
        env: prismaEnv,
        encoding: 'utf8',
      });

    // First deploy applies all migrations including pr_review_mode.
    runMigrateDeploy();

    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const beforeRollback = await client.query<{
        eval_tbl: string | null;
        reg_tbl: string | null;
      }>(
        `SELECT to_regclass('public.pr_review_evaluations') AS eval_tbl,
                to_regclass('public.registered_repos') AS reg_tbl`,
      );
      expect(beforeRollback.rows[0]?.eval_tbl).not.toBeNull();
      expect(beforeRollback.rows[0]?.reg_tbl).not.toBeNull();

      const migBefore = await client.query(
        `SELECT "migration_name" FROM "_prisma_migrations"
         WHERE "migration_name" = ANY($1::text[])
         ORDER BY "migration_name"`,
        [PR_REVIEW_MIGRATION_DIRS],
      );
      expect(migBefore.rows).toEqual(
        PR_REVIEW_MIGRATION_DIRS.map((migration_name) => ({ migration_name })),
      );

      // Confirm run_failed enum value is present after initial deploy.
      const enumBefore = await client.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'pr_review_incomplete_reason' AND e.enumlabel = 'run_failed'`,
      );
      expect(enumBefore.rows).toEqual([{ enumlabel: 'run_failed' }]);

      // Roll back and confirm tables and both _prisma_migrations rows are removed.
      const rollbackSql = readFileSync(ROLLBACK_SQL_PATH, 'utf8');
      await client.query(rollbackSql);

      const afterRollback = await client.query<{ eval_tbl: string | null; reg_tbl: string | null }>(
        `SELECT to_regclass('public.pr_review_evaluations') AS eval_tbl,
                to_regclass('public.registered_repos') AS reg_tbl`,
      );
      expect(afterRollback.rows[0]?.eval_tbl).toBeNull();
      expect(afterRollback.rows[0]?.reg_tbl).toBeNull();

      const migAfter = await client.query(
        `SELECT "migration_name" FROM "_prisma_migrations" WHERE "migration_name" = ANY($1::text[])`,
        [PR_REVIEW_MIGRATION_DIRS],
      );
      expect(migAfter.rows).toHaveLength(0);

      // Deploy again and confirm tables, both migration rows, and run_failed return.
      runMigrateDeploy();

      const afterRedeploy = await client.query<{ eval_tbl: string | null; reg_tbl: string | null }>(
        `SELECT to_regclass('public.pr_review_evaluations') AS eval_tbl,
                to_regclass('public.registered_repos') AS reg_tbl`,
      );
      expect(afterRedeploy.rows[0]?.eval_tbl).not.toBeNull();
      expect(afterRedeploy.rows[0]?.reg_tbl).not.toBeNull();

      const migRedeploy = await client.query(
        `SELECT "migration_name" FROM "_prisma_migrations"
         WHERE "migration_name" = ANY($1::text[])
         ORDER BY "migration_name"`,
        [PR_REVIEW_MIGRATION_DIRS],
      );
      expect(migRedeploy.rows).toEqual(
        PR_REVIEW_MIGRATION_DIRS.map((migration_name) => ({ migration_name })),
      );

      const enumAfter = await client.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'pr_review_incomplete_reason' AND e.enumlabel = 'run_failed'`,
      );
      expect(enumAfter.rows).toEqual([{ enumlabel: 'run_failed' }]);
    } finally {
      await client.end();
    }
  });
});
