-- Add 'run_failed' to pr_review_incomplete_reason for evaluations where a non-ignored
-- attempt ended in install_failed, build_failed, or unexplained_exit_failure.
-- Note: PostgreSQL cannot drop an individual enum value; rollback is handled via
-- packages/db/prisma/rollbacks/20261229133000_pr_review_mode.sql, which drops the
-- entire pr_review_incomplete_reason type and removes both _prisma_migrations rows.
ALTER TYPE "pr_review_incomplete_reason" ADD VALUE IF NOT EXISTS 'run_failed';
