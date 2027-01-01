import type {
  Prisma,
  PrismaClient,
  PrReviewApprovalStatus,
  PrReviewArtifact,
  PrReviewArtifactKind,
  PrReviewAttempt,
  PrReviewAttemptRunner,
  PrReviewAttemptStatus,
  PrReviewAttemptTarget,
  PrReviewContributor,
  PrReviewEvaluation,
  PrReviewEvaluationStatus,
  PrReviewExecutionStatus,
  PrReviewFinding,
  PrReviewFindingCategory,
  PrReviewFindingProvenance,
  PrReviewFindingSeverity,
  PrReviewIncompleteReason,
  PrReviewProject,
  PrReviewSource,
} from './generated/prisma/client.js';
import {
  assertCommandId,
  assertEvaluationSummarySize,
  assertExternalRunId,
  assertRepoFullName,
  assertSha1Hex,
  computeSha256Hex,
  PR_REVIEW_LIMITS,
  preparePrReviewLogTail,
  PrReviewValidationError,
  validateArtifactPayload,
  validateChangedTestFiles,
  validateConfigSource,
  validatePrReviewFindingInput,
  validateSummaryCounts,
  type ConfigSource,
  type SummaryCounts,
} from './pr-review-validation.js';

export interface CreatePrReviewProjectInput {
  name: string;
  repo: string;
  githubRepoId?: bigint | null;
  installationId?: bigint | null;
  defaultBranch: string;
  enabled?: boolean;
  config: Prisma.InputJsonObject;
}

export async function createPrReviewProject(
  db: PrismaClient,
  input: CreatePrReviewProjectInput,
): Promise<PrReviewProject> {
  if (input.name.trim().length === 0) {
    throw new PrReviewValidationError('project name must not be empty');
  }
  const repo = assertRepoFullName(input.repo, 'project repo');
  if (input.defaultBranch.trim().length === 0) {
    throw new PrReviewValidationError('defaultBranch must not be empty');
  }
  if (input.githubRepoId !== undefined && input.githubRepoId !== null && input.githubRepoId <= 0n) {
    throw new PrReviewValidationError('githubRepoId must be positive');
  }
  if (
    input.installationId !== undefined &&
    input.installationId !== null &&
    input.installationId <= 0n
  ) {
    throw new PrReviewValidationError('installationId must be positive');
  }

  return db.prReviewProject.create({
    data: {
      name: input.name,
      repo,
      githubRepoId: input.githubRepoId ?? null,
      installationId: input.installationId ?? null,
      defaultBranch: input.defaultBranch,
      enabled: input.enabled ?? true,
      config: input.config,
    },
  });
}

export async function upsertPrReviewContributor(
  db: PrismaClient,
  input: { githubUserId: bigint; githubUsername: string },
): Promise<PrReviewContributor> {
  if (input.githubUserId <= 0n) {
    throw new PrReviewValidationError('githubUserId must be positive');
  }
  const normalizedUsername = input.githubUsername.trim().toLowerCase();
  if (normalizedUsername.length === 0) {
    throw new PrReviewValidationError('githubUsername must not be empty');
  }

  return db.prReviewContributor.upsert({
    where: { githubUserId: input.githubUserId },
    update: { githubUsername: normalizedUsername },
    create: {
      githubUserId: input.githubUserId,
      githubUsername: normalizedUsername,
    },
  });
}

export interface CreatePrReviewEvaluationInput {
  projectId: string;
  contributorId: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  source: PrReviewSource;
  externalRunId?: string | null;
  approvalStatus: PrReviewApprovalStatus;
  approvedByUserId?: string | null;
  approvedByGithubUserId?: bigint | null;
  approvedAt?: Date | null;
  rejectedAt?: Date | null;
  executionStatus?: PrReviewExecutionStatus;
  configSource?: ConfigSource | null;
}

function validateEvaluationInputBase(input: CreatePrReviewEvaluationInput): {
  baseSha: string;
  headSha: string;
  externalRunId: string | null;
  configSource: Prisma.InputJsonValue | undefined;
} {
  if (
    !Number.isInteger(input.prNumber) ||
    input.prNumber < 1 ||
    input.prNumber > PR_REVIEW_LIMITS.maxPrNumber
  ) {
    throw new PrReviewValidationError(
      `prNumber must be an integer between 1 and ${PR_REVIEW_LIMITS.maxPrNumber}`,
    );
  }
  const baseSha = assertSha1Hex(input.baseSha, 'baseSha');
  const headSha = assertSha1Hex(input.headSha, 'headSha');
  const externalRunId = assertExternalRunId(input.externalRunId);
  const configSource = input.configSource
    ? (validateConfigSource(input.configSource) as unknown as Prisma.InputJsonValue)
    : undefined;
  return { baseSha, headSha, externalRunId, configSource };
}

/**
 * Create the initial evaluation row (`runSequence = 1`) for `(projectId, prNumber, baseSha, headSha)`.
 */
export async function createPrReviewEvaluation(
  db: PrismaClient,
  input: CreatePrReviewEvaluationInput,
): Promise<PrReviewEvaluation> {
  const { baseSha, headSha, externalRunId, configSource } = validateEvaluationInputBase(input);

  return db.prReviewEvaluation.create({
    data: {
      projectId: input.projectId,
      contributorId: input.contributorId,
      prNumber: input.prNumber,
      baseSha,
      headSha,
      runSequence: 1,
      source: input.source,
      externalRunId,
      approvalStatus: input.approvalStatus,
      approvedByUserId: input.approvedByUserId ?? null,
      approvedByGithubUserId: input.approvedByGithubUserId ?? null,
      approvedAt: input.approvedAt ?? null,
      rejectedAt: input.rejectedAt ?? null,
      executionStatus: input.executionStatus ?? 'pending',
      configSource,
    },
  });
}

/**
 * Create an immutable re-run evaluation for the same `(projectId, prNumber, baseSha, headSha)`
 * with `runSequence = MAX(run_sequence) + 1`.
 */
export async function createPrReviewRerunEvaluation(
  db: PrismaClient,
  input: CreatePrReviewEvaluationInput,
): Promise<PrReviewEvaluation> {
  const { baseSha, headSha, externalRunId, configSource } = validateEvaluationInputBase(input);

  return db.$transaction(async (tx) => {
    const lockKey = `${input.projectId}:${input.prNumber}:${baseSha}:${headSha}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

    const latest = await tx.prReviewEvaluation.aggregate({
      where: {
        projectId: input.projectId,
        prNumber: input.prNumber,
        baseSha,
        headSha,
      },
      _max: { runSequence: true },
    });

    const nextSequence = (latest._max.runSequence ?? 0) + 1;

    return tx.prReviewEvaluation.create({
      data: {
        projectId: input.projectId,
        contributorId: input.contributorId,
        prNumber: input.prNumber,
        baseSha,
        headSha,
        runSequence: nextSequence,
        source: input.source,
        externalRunId,
        approvalStatus: input.approvalStatus,
        approvedByUserId: input.approvedByUserId ?? null,
        approvedByGithubUserId: input.approvedByGithubUserId ?? null,
        approvedAt: input.approvedAt ?? null,
        rejectedAt: input.rejectedAt ?? null,
        executionStatus: input.executionStatus ?? 'pending',
        configSource,
      },
    });
  });
}

export interface CreatePrReviewArtifactInput {
  evaluationId: string;
  kind: Exclude<PrReviewArtifactKind, 'attempt_log_tail'>;
  payload: Uint8Array;
  sha256?: string;
}

export async function createPrReviewArtifact(
  db: PrismaClient,
  input: CreatePrReviewArtifactInput,
): Promise<PrReviewArtifact> {
  if ((input.kind as string) === 'attempt_log_tail') {
    throw new PrReviewValidationError(
      'attempt_log_tail artifacts must be stored via createPrReviewLogTailArtifact',
    );
  }
  const metadata = validateArtifactPayload(input.kind, input.payload, input.sha256);
  if (input.kind === 'comparison_list' && metadata.evaluationId !== input.evaluationId) {
    throw new PrReviewValidationError(
      `comparison_list payload evaluationId (${metadata.evaluationId}) does not match artifact evaluationId (${input.evaluationId})`,
    );
  }

  return db.prReviewArtifact.create({
    data: {
      evaluationId: input.evaluationId,
      kind: input.kind,
      payload: Buffer.from(input.payload),
      sha256: metadata.sha256,
      bytes: metadata.bytes,
    },
  });
}

export interface CreatePrReviewLogTailArtifactInput {
  evaluationId: string;
  rawLog: string | Uint8Array;
}

/**
 * Store an untrusted attempt log tail after sanitizing, applying best-effort secret
 * redaction, and keeping at most the last 64 KiB without splitting a UTF-8 character.
 * Returns `null` when nothing remains after sanitization.
 *
 * Redaction is best effort; stored log tails are dashboard-only and must never be
 * treated as safe to share publicly or post to GitHub.
 */
export async function createPrReviewLogTailArtifact(
  db: PrismaClient,
  input: CreatePrReviewLogTailArtifactInput,
): Promise<PrReviewArtifact | null> {
  const payload = preparePrReviewLogTail(input.rawLog);
  if (payload.byteLength === 0) {
    return null;
  }
  const sha256 = computeSha256Hex(payload);
  validateArtifactPayload('attempt_log_tail', payload, sha256);

  return db.prReviewArtifact.create({
    data: {
      evaluationId: input.evaluationId,
      kind: 'attempt_log_tail',
      payload: Buffer.from(payload),
      sha256,
      bytes: payload.byteLength,
    },
  });
}

export interface RecordPrReviewAttemptInput {
  id?: string;
  evaluationId: string;
  target: PrReviewAttemptTarget;
  commitSha: string;
  attemptNumber: number;
  commandId: string;
  runner: PrReviewAttemptRunner;
  status: PrReviewAttemptStatus;
  ignoredForReduction?: boolean;
  exitCode?: number | null;
  durationMs: number;
  outputBytes: number;
  outputTruncated?: boolean;
  testsLimitExceeded?: boolean;
  duplicateTestIds?: boolean;
  duplicateTestCount?: number;
  testsCount?: number;
  testsArtifactId?: string | null;
  logTailArtifactId?: string | null;
  incompleteReason?: PrReviewIncompleteReason | null;
  startedAt: Date;
  finishedAt: Date;
}

export async function recordPrReviewAttempt(
  db: PrismaClient,
  input: RecordPrReviewAttemptInput,
): Promise<PrReviewAttempt> {
  const commitSha = assertSha1Hex(input.commitSha, 'commitSha');
  const commandId = assertCommandId(input.commandId);

  return db.$transaction(async (tx) => {
    const evaluation = await tx.prReviewEvaluation.findUnique({
      where: { id: input.evaluationId },
      select: { baseSha: true, headSha: true },
    });
    if (!evaluation) {
      throw new PrReviewValidationError(`Evaluation not found: ${input.evaluationId}`);
    }
    const expectedSha = input.target === 'base' ? evaluation.baseSha : evaluation.headSha;
    if (commitSha !== expectedSha) {
      throw new PrReviewValidationError(
        `Attempt commitSha (${commitSha}) does not match evaluation ${input.target}Sha (${expectedSha})`,
      );
    }

    if (input.testsArtifactId) {
      const artifact = await tx.prReviewArtifact.findUnique({
        where: { id: input.testsArtifactId },
        select: { evaluationId: true, kind: true, payload: true, sha256: true },
      });
      if (
        !artifact ||
        artifact.evaluationId !== input.evaluationId ||
        artifact.kind !== 'attempt_tests'
      ) {
        throw new PrReviewValidationError(
          'testsArtifactId must reference an attempt_tests artifact belonging to this evaluation',
        );
      }
      const meta = validateArtifactPayload('attempt_tests', artifact.payload, artifact.sha256);
      if (!input.id || meta.attemptId !== input.id) {
        throw new PrReviewValidationError(
          'attempt_tests payload attemptId must match the recorded attempt id',
        );
      }
    }

    if (input.logTailArtifactId) {
      const artifact = await tx.prReviewArtifact.findUnique({
        where: { id: input.logTailArtifactId },
        select: { evaluationId: true, kind: true },
      });
      if (
        !artifact ||
        artifact.evaluationId !== input.evaluationId ||
        artifact.kind !== 'attempt_log_tail'
      ) {
        throw new PrReviewValidationError(
          'logTailArtifactId must reference an attempt_log_tail artifact belonging to this evaluation',
        );
      }
    }

    const ignoredForReduction = input.ignoredForReduction ?? false;
    if (ignoredForReduction) {
      if (input.status !== 'infra_error') {
        throw new PrReviewValidationError('ignoredForReduction is only allowed for infra_error');
      }
      const completedSibling = await tx.prReviewAttempt.findFirst({
        where: {
          evaluationId: input.evaluationId,
          target: input.target,
          commandId,
          status: 'completed',
        },
        select: { id: true },
      });
      if (!completedSibling) {
        throw new PrReviewValidationError(
          'ignoredForReduction requires a completed retry attempt on the same target and commandId',
        );
      }
    }

    const duplicateTestCount = input.duplicateTestCount ?? 0;

    return tx.prReviewAttempt.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        evaluationId: input.evaluationId,
        target: input.target,
        commitSha,
        attemptNumber: input.attemptNumber,
        commandId,
        runner: input.runner,
        status: input.status,
        ignoredForReduction,
        exitCode: input.exitCode ?? null,
        durationMs: input.durationMs,
        outputBytes: input.outputBytes,
        outputTruncated: input.outputTruncated ?? false,
        testsLimitExceeded: input.testsLimitExceeded ?? false,
        duplicateTestIds: input.duplicateTestIds ?? duplicateTestCount > 0,
        duplicateTestCount,
        testsCount: input.testsCount ?? 0,
        testsArtifactId: input.testsArtifactId ?? null,
        logTailArtifactId: input.logTailArtifactId ?? null,
        incompleteReason: input.incompleteReason ?? null,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
      },
    });
  });
}

export interface RecordPrReviewFindingInput {
  findingKey: string;
  category: PrReviewFindingCategory;
  severity: PrReviewFindingSeverity;
  ruleId: string;
  title: string;
  titleTruncated?: boolean;
  message: string;
  messageTruncated?: boolean;
  totalCount: number;
  evidenceTruncated?: boolean;
  provenance: PrReviewFindingProvenance;
  evidence: unknown[];
}

export async function recordPrReviewFindings(
  db: PrismaClient,
  evaluationId: string,
  findings: RecordPrReviewFindingInput[],
): Promise<PrReviewFinding[]> {
  if (findings.length > PR_REVIEW_LIMITS.maxFindings) {
    throw new PrReviewValidationError(
      `findings count (${findings.length}) exceeds ${PR_REVIEW_LIMITS.maxFindings}`,
    );
  }

  return db.$transaction(async (tx) => {
    const lockKey = `pr_review_findings:${evaluationId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

    const existingCount = await tx.prReviewFinding.count({ where: { evaluationId } });
    if (existingCount + findings.length > PR_REVIEW_LIMITS.maxFindings) {
      throw new PrReviewValidationError(
        `total findings for evaluation exceed ${PR_REVIEW_LIMITS.maxFindings}`,
      );
    }

    const created: PrReviewFinding[] = [];
    for (const finding of findings) {
      const evidenceTruncated =
        finding.evidenceTruncated ?? finding.totalCount > finding.evidence.length;
      const validatedEvidence = validatePrReviewFindingInput({
        findingKey: finding.findingKey,
        category: finding.category,
        ruleId: finding.ruleId,
        title: finding.title,
        titleTruncated: finding.titleTruncated ?? false,
        message: finding.message,
        messageTruncated: finding.messageTruncated ?? false,
        totalCount: finding.totalCount,
        evidenceTruncated,
        provenance: finding.provenance,
        evidence: finding.evidence,
      });

      const row = await tx.prReviewFinding.create({
        data: {
          evaluationId,
          findingKey: finding.findingKey,
          category: finding.category,
          severity: finding.severity,
          ruleId: finding.ruleId,
          title: finding.title,
          titleTruncated: finding.titleTruncated ?? false,
          message: finding.message,
          messageTruncated: finding.messageTruncated ?? false,
          totalCount: finding.totalCount,
          evidenceTruncated,
          provenance: finding.provenance,
          evidence: validatedEvidence as unknown as Prisma.InputJsonValue,
        },
      });
      created.push(row);
    }
    return created;
  });
}

export interface FinishPrReviewEvaluationInput {
  evaluationId: string;
  configSource: ConfigSource;
  status: PrReviewEvaluationStatus;
  incompleteReason?: PrReviewIncompleteReason | null;
  unconfirmedChange: boolean;
  testFilesChanged: boolean;
  changedTestFiles: string[];
  changedTestFilesTotal: number;
  changedTestFilesTruncated: boolean;
  comparisonsArtifactId?: string | null;
  comparisonsCount: number;
  findingsLimitExceeded: boolean;
  summaryCounts: SummaryCounts;
  totalDurationMs: number;
  completedAt: Date;
}

export async function finishPrReviewEvaluation(
  db: PrismaClient,
  input: FinishPrReviewEvaluationInput,
): Promise<PrReviewEvaluation> {
  const validatedConfigSource = validateConfigSource(input.configSource);
  const validatedChangedFiles = validateChangedTestFiles(
    input.changedTestFiles,
    input.changedTestFilesTotal,
    input.changedTestFilesTruncated,
  );
  const validatedSummaryCounts = validateSummaryCounts(input.summaryCounts, input.comparisonsCount);

  return db.$transaction(async (tx) => {
    const existingEvaluation = await tx.prReviewEvaluation.findUnique({
      where: { id: input.evaluationId },
      include: {
        attempts: {
          orderBy: [{ target: 'asc' }, { commandId: 'asc' }, { attemptNumber: 'asc' }],
          include: {
            testsArtifact: { select: { id: true, kind: true, sha256: true, bytes: true } },
            logTailArtifact: { select: { id: true, kind: true, sha256: true, bytes: true } },
          },
        },
        findings: {
          orderBy: [{ severity: 'desc' }, { ruleId: 'asc' }, { findingKey: 'asc' }],
        },
      },
    });
    if (!existingEvaluation) {
      throw new PrReviewValidationError(`Evaluation not found: ${input.evaluationId}`);
    }

    let comparisonsRef: {
      kind: 'comparison_list';
      id: string;
      sha256: string;
      bytes: number;
    } | null = null;

    if (input.comparisonsArtifactId) {
      const artifact = await tx.prReviewArtifact.findUnique({
        where: { id: input.comparisonsArtifactId },
        select: { evaluationId: true, kind: true, payload: true, sha256: true, bytes: true },
      });
      if (
        !artifact ||
        artifact.evaluationId !== input.evaluationId ||
        artifact.kind !== 'comparison_list'
      ) {
        throw new PrReviewValidationError(
          'comparisonsArtifactId must reference a comparison_list artifact belonging to this evaluation',
        );
      }
      const meta = validateArtifactPayload('comparison_list', artifact.payload, artifact.sha256);
      if (meta.evaluationId !== input.evaluationId) {
        throw new PrReviewValidationError(
          `comparison_list payload evaluationId (${meta.evaluationId}) does not match evaluation id (${input.evaluationId})`,
        );
      }
      if (meta.comparisonsCount !== input.comparisonsCount) {
        throw new PrReviewValidationError(
          `comparisonsCount (${input.comparisonsCount}) does not match artifact length (${meta.comparisonsCount})`,
        );
      }
      if (meta.comparisonCounts) {
        for (const [key, value] of Object.entries(meta.comparisonCounts)) {
          if (validatedSummaryCounts[key as keyof SummaryCounts] !== value) {
            throw new PrReviewValidationError(
              `summaryCounts.${key} does not match comparison_list artifact`,
            );
          }
        }
      }
      comparisonsRef = {
        kind: 'comparison_list',
        id: input.comparisonsArtifactId,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
      };
    }

    const toAttemptSummary = (attempt: (typeof existingEvaluation.attempts)[number]) => ({
      id: attempt.id,
      target: attempt.target,
      commitSha: attempt.commitSha,
      attemptNumber: attempt.attemptNumber,
      commandId: attempt.commandId,
      runner: attempt.runner,
      status: attempt.status,
      ignoredForReduction: attempt.ignoredForReduction,
      exitCode: attempt.exitCode,
      durationMs: attempt.durationMs,
      outputBytes: attempt.outputBytes,
      outputTruncated: attempt.outputTruncated,
      testsLimitExceeded: attempt.testsLimitExceeded,
      duplicateTestIds: attempt.duplicateTestIds,
      duplicateTestCount: attempt.duplicateTestCount,
      testsCount: attempt.testsCount,
      testsRef: attempt.testsArtifact
        ? {
            kind: attempt.testsArtifact.kind,
            id: attempt.testsArtifact.id,
            sha256: attempt.testsArtifact.sha256,
            bytes: attempt.testsArtifact.bytes,
          }
        : null,
      logTailRef: attempt.logTailArtifact
        ? {
            kind: attempt.logTailArtifact.kind,
            id: attempt.logTailArtifact.id,
            sha256: attempt.logTailArtifact.sha256,
            bytes: attempt.logTailArtifact.bytes,
          }
        : null,
      incompleteReason: attempt.incompleteReason,
      startedAt: attempt.startedAt.toISOString(),
      finishedAt: attempt.finishedAt.toISOString(),
    });

    assertEvaluationSummarySize({
      schemaVersion: existingEvaluation.schemaVersion,
      id: existingEvaluation.id,
      projectId: existingEvaluation.projectId,
      prNumber: existingEvaluation.prNumber,
      baseSha: existingEvaluation.baseSha,
      headSha: existingEvaluation.headSha,
      source: existingEvaluation.source,
      externalRunId: existingEvaluation.externalRunId,
      provenance: existingEvaluation.provenance,
      configSource: validatedConfigSource,
      status: input.status,
      incompleteReason: input.incompleteReason ?? null,
      unconfirmedChange: input.unconfirmedChange,
      testFilesChanged: input.testFilesChanged,
      changedTestFiles: validatedChangedFiles,
      changedTestFilesTotal: input.changedTestFilesTotal,
      changedTestFilesTruncated: input.changedTestFilesTruncated,
      baseAttempts: existingEvaluation.attempts
        .filter((attempt) => attempt.target === 'base')
        .map(toAttemptSummary),
      headAttempts: existingEvaluation.attempts
        .filter((attempt) => attempt.target === 'head')
        .map(toAttemptSummary),
      comparisonsRef,
      comparisonsCount: input.comparisonsCount,
      findings: existingEvaluation.findings.map((finding) => ({
        id: finding.findingKey,
        category: finding.category,
        severity: finding.severity,
        ruleId: finding.ruleId,
        title: finding.title,
        titleTruncated: finding.titleTruncated,
        message: finding.message,
        messageTruncated: finding.messageTruncated,
        totalCount: finding.totalCount,
        evidenceTruncated: finding.evidenceTruncated,
        provenance: finding.provenance,
        evidence: finding.evidence,
      })),
      findingsLimitExceeded: input.findingsLimitExceeded,
      summaryCounts: validatedSummaryCounts,
      totalDurationMs: input.totalDurationMs,
      createdAt: existingEvaluation.createdAt.toISOString(),
      completedAt: input.completedAt.toISOString(),
    });

    return tx.prReviewEvaluation.update({
      where: { id: input.evaluationId },
      data: {
        executionStatus: 'finished',
        configSource: validatedConfigSource as unknown as Prisma.InputJsonValue,
        status: input.status,
        incompleteReason: input.incompleteReason ?? null,
        unconfirmedChange: input.unconfirmedChange,
        testFilesChanged: input.testFilesChanged,
        changedTestFiles: validatedChangedFiles,
        changedTestFilesTotal: input.changedTestFilesTotal,
        changedTestFilesTruncated: input.changedTestFilesTruncated,
        comparisonsArtifactId: input.comparisonsArtifactId ?? null,
        comparisonsCount: input.comparisonsCount,
        findingsLimitExceeded: input.findingsLimitExceeded,
        summaryCounts: validatedSummaryCounts,
        totalDurationMs: input.totalDurationMs,
        completedAt: input.completedAt,
      },
    });
  });
}

export async function getPrReviewEvaluationById(
  db: PrismaClient,
  id: string,
): Promise<
  | (PrReviewEvaluation & {
      attempts: PrReviewAttempt[];
      findings: PrReviewFinding[];
    })
  | null
> {
  return db.prReviewEvaluation.findUnique({
    where: { id },
    include: {
      attempts: {
        orderBy: [{ target: 'asc' }, { commandId: 'asc' }, { attemptNumber: 'asc' }],
      },
      findings: {
        orderBy: [{ severity: 'desc' }, { ruleId: 'asc' }, { findingKey: 'asc' }],
      },
    },
  });
}

export async function getLatestPrReviewEvaluation(
  db: PrismaClient,
  params: { projectId: string; prNumber: number; baseSha?: string; headSha?: string },
): Promise<PrReviewEvaluation | null> {
  return db.prReviewEvaluation.findFirst({
    where: {
      projectId: params.projectId,
      prNumber: params.prNumber,
      ...(params.baseSha ? { baseSha: params.baseSha } : {}),
      ...(params.headSha ? { headSha: params.headSha } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { runSequence: 'desc' }],
  });
}
