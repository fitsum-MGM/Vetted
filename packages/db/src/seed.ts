import { type Prisma, UserRole, type PrismaClient } from './generated/prisma/client.js';

// Leading "!" can never verify against any password hash algorithm; real hashing arrives with the auth phase.
export const LOCKED_PASSWORD_HASH = '!locked-no-login';

export interface SeedOptions {
  reviewerPasswordHash?: string;
  includeGoTasksApi?: boolean;
}

export interface SeedSummary {
  challenges: number;
  users: number;
}

const SAMPLE_CONFIG = {
  weights: {
    functionalTests: 50,
    codeQuality: 20,
    requirementsChecklist: 15,
    repositoryHygiene: 10,
    documentation: 5,
  },
  limits: {
    cpu: 1,
    memoryMb: 512,
    pids: 64,
    timeoutSeconds: 120,
  },
  scoring: {
    version: 1,
    weights: {
      functional: 50,
      quality: 20,
      checklist: 15,
      hygiene: 10,
      documentation: 5,
    },
    levelPoints: {
      required: 2,
      recommended: 1,
    },
    penalties: {
      committedNodeModules: 30,
      extraDependencyEach: 15,
      extraDependencyMax: 45,
    },
  },
};

const SAMPLE_CHALLENGES = [
  {
    name: 'Node CRUD Challenge',
    repo: 'example-org/node-crud-challenge',
    runnerType: 'node-crud',
    config: SAMPLE_CONFIG,
  },
] as const;

const GO_TASKS_API_TEST_SUITE = 'go-tasks-api';

const GO_TASKS_API_CHALLENGE = {
  name: 'Go Tasks API Challenge',
  repo: 'example-org/go-tasks-api',
  runnerType: 'go-api',
  config: {
    ...SAMPLE_CONFIG,
    testSuite: GO_TASKS_API_TEST_SUITE,
  },
} as const;

function withTestSuite(existingConfig: unknown, testSuite: string): Record<string, unknown> {
  if (
    typeof existingConfig === 'object' &&
    existingConfig !== null &&
    !Array.isArray(existingConfig)
  ) {
    return {
      ...(existingConfig as Record<string, unknown>),
      testSuite,
    };
  }
  return {
    ...SAMPLE_CONFIG,
    testSuite,
  };
}

/**
 * Idempotently seed sample challenges and a reviewer user.
 * When reviewerPasswordHash is provided, creates or updates the reviewer with that hash.
 * When omitted, creates the reviewer with the locked placeholder and leaves an existing hash intact.
 * When includeGoTasksApi is true (or SEED_GO_TASKS_API=1), also seeds the go-tasks-api challenge.
 * Refuses to run when NODE_ENV is "production".
 */
export async function runSeed(client: PrismaClient, options?: SeedOptions): Promise<SeedSummary> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run database seed when NODE_ENV is "production"');
  }

  const includeGoTasksApi =
    options?.includeGoTasksApi === true || process.env.SEED_GO_TASKS_API === '1';
  for (const challenge of SAMPLE_CHALLENGES) {
    await client.challenge.upsert({
      where: { repo: challenge.repo },
      update: {
        name: challenge.name,
        runnerType: challenge.runnerType,
        config: challenge.config,
      },
      create: {
        name: challenge.name,
        repo: challenge.repo,
        runnerType: challenge.runnerType,
        config: challenge.config,
      },
    });
  }

  if (includeGoTasksApi) {
    const existingGo = await client.challenge.findUnique({
      where: { repo: GO_TASKS_API_CHALLENGE.repo },
      select: { config: true },
    });
    if (existingGo) {
      await client.challenge.update({
        where: { repo: GO_TASKS_API_CHALLENGE.repo },
        data: {
          name: GO_TASKS_API_CHALLENGE.name,
          runnerType: GO_TASKS_API_CHALLENGE.runnerType,
          config: withTestSuite(
            existingGo.config,
            GO_TASKS_API_TEST_SUITE,
          ) as Prisma.InputJsonValue,
        },
      });
    } else {
      await client.challenge.create({
        data: {
          name: GO_TASKS_API_CHALLENGE.name,
          repo: GO_TASKS_API_CHALLENGE.repo,
          runnerType: GO_TASKS_API_CHALLENGE.runnerType,
          config: GO_TASKS_API_CHALLENGE.config,
        },
      });
    }
  }

  await client.user.upsert({
    where: { email: 'reviewer@example.com' },
    update: {
      role: UserRole.reviewer,
      ...(options?.reviewerPasswordHash !== undefined
        ? { passwordHash: options.reviewerPasswordHash }
        : {}),
    },
    create: {
      email: 'reviewer@example.com',
      role: UserRole.reviewer,
      passwordHash: options?.reviewerPasswordHash ?? LOCKED_PASSWORD_HASH,
    },
  });

  const [challenges, users] = await Promise.all([client.challenge.count(), client.user.count()]);

  return { challenges, users };
}
