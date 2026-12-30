-- Manual rollback script for PR review mode migrations:
--   - 20261229133000_pr_review_mode
--   - 20261230112500_pr_review_run_failed_reason
-- PostgreSQL cannot drop an individual enum value, so rolling back
-- 20261230112500_pr_review_run_failed_reason requires dropping the entire
-- pr_review_incomplete_reason type as part of this PR review rollback.
-- Existing challenge tables and rows are untouched.
-- Back up PR review tables before running if they contain data you need to keep.

DROP TRIGGER IF EXISTS "pr_review_projects_sync_registered_repo_truncate" ON "pr_review_projects";
DROP TRIGGER IF EXISTS "challenges_sync_registered_repo_truncate" ON "challenges";
DROP FUNCTION IF EXISTS truncate_registered_repos_by_kind();
DROP TRIGGER IF EXISTS "pr_review_projects_sync_registered_repo_delete" ON "pr_review_projects";
DROP TRIGGER IF EXISTS "pr_review_projects_sync_registered_repo_update" ON "pr_review_projects";
DROP TRIGGER IF EXISTS "pr_review_projects_sync_registered_repo_insert" ON "pr_review_projects";
DROP TRIGGER IF EXISTS "challenges_sync_registered_repo_delete" ON "challenges";
DROP TRIGGER IF EXISTS "challenges_sync_registered_repo_update" ON "challenges";
DROP TRIGGER IF EXISTS "challenges_sync_registered_repo_insert" ON "challenges";
DROP FUNCTION IF EXISTS sync_registered_repo();

DROP INDEX IF EXISTS "challenges_repo_lower_key";

-- Break circular FK between pr_review_evaluations and pr_review_artifacts before dropping tables.
ALTER TABLE IF EXISTS "pr_review_evaluations"
  DROP CONSTRAINT IF EXISTS "pr_review_evaluations_comparisons_artifact_id_id_fkey";

DROP TABLE IF EXISTS "pr_review_findings";
DROP TABLE IF EXISTS "pr_review_attempts";
DROP TABLE IF EXISTS "pr_review_artifacts";
DROP TABLE IF EXISTS "pr_review_evaluations";
DROP TABLE IF EXISTS "pr_review_contributors";
DROP TABLE IF EXISTS "pr_review_projects";
DROP TABLE IF EXISTS "registered_repos";

DROP TYPE IF EXISTS "pr_review_finding_provenance";
DROP TYPE IF EXISTS "pr_review_finding_severity";
DROP TYPE IF EXISTS "pr_review_finding_category";
DROP TYPE IF EXISTS "pr_review_artifact_kind";
DROP TYPE IF EXISTS "pr_review_attempt_status";
DROP TYPE IF EXISTS "pr_review_attempt_runner";
DROP TYPE IF EXISTS "pr_review_attempt_target";
DROP TYPE IF EXISTS "pr_review_incomplete_reason";
DROP TYPE IF EXISTS "pr_review_evaluation_status";
DROP TYPE IF EXISTS "pr_review_provenance";
DROP TYPE IF EXISTS "pr_review_source";
DROP TYPE IF EXISTS "pr_review_execution_status";
DROP TYPE IF EXISTS "pr_review_approval_status";
DROP TYPE IF EXISTS "repo_kind";

DELETE FROM "_prisma_migrations"
WHERE "migration_name" IN (
  '20261229133000_pr_review_mode',
  '20261230112500_pr_review_run_failed_reason'
);
