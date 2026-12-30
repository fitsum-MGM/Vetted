import type { PrismaClient } from './generated/prisma/client.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PurgeExpiredPrReviewsOptions {
  db: PrismaClient;
  retentionDays: number;
  actorUserId?: string | null;
  now?: () => Date;
}

export interface PrReviewRetentionPurgeResult {
  deletedEvaluations: number;
  deletedAttempts: number;
  deletedFindings: number;
  deletedArtifacts: number;
  deletedContributors: number;
  skippedActive: number;
  cutoffDate: Date;
}

/**
 * Purge expired PR review evaluations that are not queued or running, together with
 * their dependent findings, attempts, artifacts (including redacted log tails), and
 * orphaned contributors. Projects and `registered_repos` are preserved.
 * Records a non-PII `audit_log` entry.
 */
export async function purgeExpiredPrReviews(
  options: PurgeExpiredPrReviewsOptions,
): Promise<PrReviewRetentionPurgeResult> {
  const { db, retentionDays, actorUserId = null, now = () => new Date() } = options;
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    throw new Error('retentionDays must be a positive integer');
  }

  const cutoffDate = new Date(now().getTime() - retentionDays * MS_PER_DAY);

  const counts = await db.$transaction(async (tx) => {
    const skippedActive = await tx.prReviewEvaluation.count({
      where: {
        createdAt: { lt: cutoffDate },
        executionStatus: { in: ['queued', 'running'] },
      },
    });

    const expiredEvaluations = await tx.prReviewEvaluation.findMany({
      where: {
        createdAt: { lt: cutoffDate },
        executionStatus: { notIn: ['queued', 'running'] },
      },
      select: { id: true, contributorId: true },
    });

    if (expiredEvaluations.length === 0) {
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'pr_review.retention.purge',
          target: `evaluations=0,attempts=0,findings=0,artifacts=0,contributors=0,skippedActive=${skippedActive}`,
        },
      });
      return {
        deletedEvaluations: 0,
        deletedAttempts: 0,
        deletedFindings: 0,
        deletedArtifacts: 0,
        deletedContributors: 0,
        skippedActive,
      };
    }

    const evaluationIds = expiredEvaluations.map((evaluation) => evaluation.id);
    const affectedContributorIds = Array.from(
      new Set(expiredEvaluations.map((evaluation) => evaluation.contributorId)),
    );

    const deletedFindings = await tx.prReviewFinding.deleteMany({
      where: { evaluationId: { in: evaluationIds } },
    });

    const deletedAttempts = await tx.prReviewAttempt.deleteMany({
      where: { evaluationId: { in: evaluationIds } },
    });

    // Break the circular FK between pr_review_evaluations.comparisons_artifact_id
    // and pr_review_artifacts.evaluation_id before removing artifacts.
    await tx.prReviewEvaluation.updateMany({
      where: { id: { in: evaluationIds }, comparisonsArtifactId: { not: null } },
      data: { comparisonsArtifactId: null },
    });

    const deletedArtifacts = await tx.prReviewArtifact.deleteMany({
      where: { evaluationId: { in: evaluationIds } },
    });

    const deletedEvaluations = await tx.prReviewEvaluation.deleteMany({
      where: { id: { in: evaluationIds } },
    });

    const deletedContributors = await tx.prReviewContributor.deleteMany({
      where: {
        id: { in: affectedContributorIds },
        evaluations: { none: {} },
      },
    });

    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        action: 'pr_review.retention.purge',
        target:
          `evaluations=${deletedEvaluations.count},` +
          `attempts=${deletedAttempts.count},` +
          `findings=${deletedFindings.count},` +
          `artifacts=${deletedArtifacts.count},` +
          `contributors=${deletedContributors.count},` +
          `skippedActive=${skippedActive}`,
      },
    });

    return {
      deletedEvaluations: deletedEvaluations.count,
      deletedAttempts: deletedAttempts.count,
      deletedFindings: deletedFindings.count,
      deletedArtifacts: deletedArtifacts.count,
      deletedContributors: deletedContributors.count,
      skippedActive,
    };
  });

  return {
    ...counts,
    cutoffDate,
  };
}
