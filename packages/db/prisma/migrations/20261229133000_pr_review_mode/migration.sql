-- Preflight: abort cleanly if existing challenge rows already collide case-insensitively.
DO $$
DECLARE
  duplicate_repos TEXT;
BEGIN
  SELECT string_agg(repo_lower, ', ' ORDER BY repo_lower)
    INTO duplicate_repos
  FROM (
    SELECT LOWER("repo") AS repo_lower
    FROM "challenges"
    GROUP BY LOWER("repo")
    HAVING COUNT(*) > 1
  ) dupes;

  IF duplicate_repos IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot enable case-insensitive repository exclusivity: duplicate challenges found (case-insensitive): %', duplicate_repos;
  END IF;
END
$$;

-- CreateEnum
CREATE TYPE "repo_kind" AS ENUM ('challenge', 'pr_review');

-- CreateEnum
CREATE TYPE "pr_review_approval_status" AS ENUM ('not_required', 'awaiting_approval', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "pr_review_execution_status" AS ENUM ('pending', 'queued', 'running', 'finished', 'cancelled');

-- CreateEnum
CREATE TYPE "pr_review_source" AS ENUM ('sandbox', 'github_actions');

-- CreateEnum
CREATE TYPE "pr_review_provenance" AS ENUM ('reported_by_pr_run');

-- CreateEnum
CREATE TYPE "pr_review_evaluation_status" AS ENUM ('completed', 'incomplete', 'infrastructure_error');

-- CreateEnum
CREATE TYPE "pr_review_incomplete_reason" AS ENUM (
  'tests_limit_exceeded',
  'comparisons_limit_exceeded',
  'findings_limit_exceeded',
  'output_limit_exceeded',
  'payload_limit_exceeded',
  'attempt_timeout',
  'total_timeout',
  'invalid_report'
);

-- CreateEnum
CREATE TYPE "pr_review_attempt_target" AS ENUM ('base', 'head');

-- CreateEnum
CREATE TYPE "pr_review_attempt_runner" AS ENUM ('node-test', 'go-test', 'custom');

-- CreateEnum
CREATE TYPE "pr_review_attempt_status" AS ENUM (
  'completed',
  'install_failed',
  'build_failed',
  'unexplained_exit_failure',
  'incomplete',
  'timed_out',
  'oom_killed',
  'infra_error'
);

-- CreateEnum
CREATE TYPE "pr_review_artifact_kind" AS ENUM ('attempt_tests', 'comparison_list', 'attempt_log_tail');

-- CreateEnum
CREATE TYPE "pr_review_finding_category" AS ENUM (
  'test_regression',
  'test_modified',
  'config_issue',
  'static_analysis',
  'hygiene',
  'security',
  'runtime'
);

-- CreateEnum
CREATE TYPE "pr_review_finding_severity" AS ENUM ('info', 'low', 'medium', 'high', 'critical');

-- CreateEnum
CREATE TYPE "pr_review_finding_provenance" AS ENUM (
  'base_config',
  'reported_by_pr_run',
  'diff_analysis',
  'system'
);

-- CreateTable
CREATE TABLE "registered_repos" (
    "repo_lower" TEXT NOT NULL,
    "kind" "repo_kind" NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registered_repos_pkey" PRIMARY KEY ("repo_lower")
);

-- CreateTable
CREATE TABLE "pr_review_projects" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "github_repo_id" BIGINT,
    "installation_id" BIGINT,
    "default_branch" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "pr_review_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_review_contributors" (
    "id" UUID NOT NULL,
    "github_user_id" BIGINT NOT NULL,
    "github_username" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "pr_review_contributors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_review_evaluations" (
    "id" UUID NOT NULL,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "project_id" UUID NOT NULL,
    "contributor_id" UUID NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "base_sha" TEXT NOT NULL,
    "head_sha" TEXT NOT NULL,
    "run_sequence" INTEGER NOT NULL DEFAULT 1,
    "source" "pr_review_source" NOT NULL,
    "external_run_id" TEXT,
    "provenance" "pr_review_provenance" NOT NULL DEFAULT 'reported_by_pr_run',
    "approval_status" "pr_review_approval_status" NOT NULL,
    "approved_by_user_id" UUID,
    "approved_by_github_user_id" BIGINT,
    "approved_at" TIMESTAMPTZ,
    "rejected_at" TIMESTAMPTZ,
    "execution_status" "pr_review_execution_status" NOT NULL DEFAULT 'pending',
    "config_source" JSONB,
    "status" "pr_review_evaluation_status",
    "incomplete_reason" "pr_review_incomplete_reason",
    "unconfirmed_change" BOOLEAN NOT NULL DEFAULT false,
    "test_files_changed" BOOLEAN NOT NULL DEFAULT false,
    "changed_test_files" JSONB NOT NULL DEFAULT '[]',
    "changed_test_files_total" INTEGER NOT NULL DEFAULT 0,
    "changed_test_files_truncated" BOOLEAN NOT NULL DEFAULT false,
    "comparisons_artifact_id" UUID,
    "comparisons_count" INTEGER NOT NULL DEFAULT 0,
    "findings_limit_exceeded" BOOLEAN NOT NULL DEFAULT false,
    "summary_counts" JSONB,
    "total_duration_ms" INTEGER,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ,

    CONSTRAINT "pr_review_evaluations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_review_attempts" (
    "id" UUID NOT NULL,
    "evaluation_id" UUID NOT NULL,
    "target" "pr_review_attempt_target" NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "command_id" TEXT NOT NULL,
    "runner" "pr_review_attempt_runner" NOT NULL,
    "status" "pr_review_attempt_status" NOT NULL,
    "ignored_for_reduction" BOOLEAN NOT NULL DEFAULT false,
    "exit_code" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "output_bytes" INTEGER NOT NULL,
    "output_truncated" BOOLEAN NOT NULL DEFAULT false,
    "tests_limit_exceeded" BOOLEAN NOT NULL DEFAULT false,
    "duplicate_test_ids" BOOLEAN NOT NULL DEFAULT false,
    "duplicate_test_count" INTEGER NOT NULL DEFAULT 0,
    "tests_count" INTEGER NOT NULL DEFAULT 0,
    "tests_artifact_id" UUID,
    "log_tail_artifact_id" UUID,
    "incomplete_reason" "pr_review_incomplete_reason",
    "started_at" TIMESTAMPTZ NOT NULL,
    "finished_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "pr_review_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_review_findings" (
    "id" UUID NOT NULL,
    "evaluation_id" UUID NOT NULL,
    "finding_key" TEXT NOT NULL,
    "category" "pr_review_finding_category" NOT NULL,
    "severity" "pr_review_finding_severity" NOT NULL,
    "rule_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "title_truncated" BOOLEAN NOT NULL DEFAULT false,
    "message" TEXT NOT NULL,
    "message_truncated" BOOLEAN NOT NULL DEFAULT false,
    "total_count" INTEGER NOT NULL,
    "evidence_truncated" BOOLEAN NOT NULL DEFAULT false,
    "provenance" "pr_review_finding_provenance" NOT NULL,
    "evidence" JSONB NOT NULL,

    CONSTRAINT "pr_review_findings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_review_artifacts" (
    "id" UUID NOT NULL,
    "evaluation_id" UUID NOT NULL,
    "kind" "pr_review_artifact_kind" NOT NULL,
    "payload" BYTEA NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_review_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (keep existing challenges_repo_key intact for existing upsert callers)
CREATE UNIQUE INDEX "challenges_repo_lower_key" ON "challenges" (LOWER("repo"));

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_projects_repo_key" ON "pr_review_projects"("repo");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_projects_repo_lower_key" ON "pr_review_projects" (LOWER("repo"));

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_projects_github_repo_id_key" ON "pr_review_projects"("github_repo_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_contributors_github_user_id_key" ON "pr_review_contributors"("github_user_id");

-- CreateIndex
CREATE INDEX "pr_review_contributors_github_username_idx" ON "pr_review_contributors"("github_username");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_evaluations_comparisons_artifact_id_key" ON "pr_review_evaluations"("comparisons_artifact_id");

-- CreateIndex
CREATE INDEX "pr_review_evaluations_project_id_pr_number_created_at_idx" ON "pr_review_evaluations"("project_id", "pr_number", "created_at");

-- CreateIndex
CREATE INDEX "pr_review_evaluations_approval_status_execution_status_idx" ON "pr_review_evaluations"("approval_status", "execution_status");

-- CreateIndex
CREATE INDEX "pr_review_evaluations_status_idx" ON "pr_review_evaluations"("status");

-- CreateIndex
CREATE INDEX "pr_review_evaluations_contributor_id_idx" ON "pr_review_evaluations"("contributor_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_evaluations_project_id_pr_number_base_sha_head_sh_key" ON "pr_review_evaluations"("project_id", "pr_number", "base_sha", "head_sha", "run_sequence");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_evaluations_comparisons_artifact_id_id_key" ON "pr_review_evaluations"("comparisons_artifact_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_attempts_tests_artifact_id_key" ON "pr_review_attempts"("tests_artifact_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_attempts_log_tail_artifact_id_key" ON "pr_review_attempts"("log_tail_artifact_id");

-- CreateIndex
CREATE INDEX "pr_review_attempts_evaluation_id_target_idx" ON "pr_review_attempts"("evaluation_id", "target");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_attempts_evaluation_id_target_command_id_attempt__key" ON "pr_review_attempts"("evaluation_id", "target", "command_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_attempts_tests_artifact_id_evaluation_id_key" ON "pr_review_attempts"("tests_artifact_id", "evaluation_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_attempts_log_tail_artifact_id_evaluation_id_key" ON "pr_review_attempts"("log_tail_artifact_id", "evaluation_id");

-- CreateIndex
CREATE INDEX "pr_review_findings_evaluation_id_severity_idx" ON "pr_review_findings"("evaluation_id", "severity");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_findings_evaluation_id_finding_key_key" ON "pr_review_findings"("evaluation_id", "finding_key");

-- Enforce ADR-016 aggregation rule: at most one finding per rule_id for test.* and diff.tests_modified.
CREATE UNIQUE INDEX "pr_review_findings_aggregated_rule_key"
  ON "pr_review_findings"("evaluation_id", "rule_id")
  WHERE "rule_id" LIKE 'test.%' OR "rule_id" = 'diff.tests_modified';

-- CreateIndex
CREATE INDEX "pr_review_artifacts_evaluation_id_kind_idx" ON "pr_review_artifacts"("evaluation_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "pr_review_artifacts_id_evaluation_id_key" ON "pr_review_artifacts"("id", "evaluation_id");

-- AddForeignKey
ALTER TABLE "pr_review_evaluations" ADD CONSTRAINT "pr_review_evaluations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "pr_review_projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_evaluations" ADD CONSTRAINT "pr_review_evaluations_contributor_id_fkey" FOREIGN KEY ("contributor_id") REFERENCES "pr_review_contributors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_evaluations" ADD CONSTRAINT "pr_review_evaluations_approved_by_user_id_fkey" FOREIGN KEY ("approved_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_evaluations" ADD CONSTRAINT "pr_review_evaluations_comparisons_artifact_id_id_fkey" FOREIGN KEY ("comparisons_artifact_id", "id") REFERENCES "pr_review_artifacts"("id", "evaluation_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_attempts" ADD CONSTRAINT "pr_review_attempts_evaluation_id_fkey" FOREIGN KEY ("evaluation_id") REFERENCES "pr_review_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_attempts" ADD CONSTRAINT "pr_review_attempts_tests_artifact_id_evaluation_id_fkey" FOREIGN KEY ("tests_artifact_id", "evaluation_id") REFERENCES "pr_review_artifacts"("id", "evaluation_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_attempts" ADD CONSTRAINT "pr_review_attempts_log_tail_artifact_id_evaluation_id_fkey" FOREIGN KEY ("log_tail_artifact_id", "evaluation_id") REFERENCES "pr_review_artifacts"("id", "evaluation_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_findings" ADD CONSTRAINT "pr_review_findings_evaluation_id_fkey" FOREIGN KEY ("evaluation_id") REFERENCES "pr_review_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_review_artifacts" ADD CONSTRAINT "pr_review_artifacts_evaluation_id_fkey" FOREIGN KEY ("evaluation_id") REFERENCES "pr_review_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraints: pr_review_projects
ALTER TABLE "pr_review_projects"
  ADD CONSTRAINT "pr_review_projects_name_non_empty" CHECK (btrim("name") <> ''),
  ADD CONSTRAINT "pr_review_projects_repo_non_empty" CHECK (btrim("repo") <> ''),
  ADD CONSTRAINT "pr_review_projects_repo_owner_name_format" CHECK (
    "repo" ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'
    AND "repo" NOT LIKE '%..%'
    AND split_part("repo", '/', 1) <> '.'
    AND split_part("repo", '/', 2) <> '.'
  ),
  ADD CONSTRAINT "pr_review_projects_default_branch_non_empty" CHECK (btrim("default_branch") <> ''),
  ADD CONSTRAINT "pr_review_projects_github_repo_id_positive" CHECK ("github_repo_id" IS NULL OR "github_repo_id" > 0),
  ADD CONSTRAINT "pr_review_projects_installation_id_positive" CHECK ("installation_id" IS NULL OR "installation_id" > 0),
  ADD CONSTRAINT "pr_review_projects_config_object" CHECK (jsonb_typeof("config") = 'object');

-- CheckConstraints: pr_review_contributors
ALTER TABLE "pr_review_contributors"
  ADD CONSTRAINT "pr_review_contributors_github_user_id_positive" CHECK ("github_user_id" > 0),
  ADD CONSTRAINT "pr_review_contributors_username_normalized" CHECK (btrim("github_username") <> '' AND "github_username" = LOWER("github_username"));

-- CheckConstraints: pr_review_evaluations
ALTER TABLE "pr_review_evaluations"
  ADD CONSTRAINT "pr_review_evaluations_schema_version_v1" CHECK ("schema_version" = 1),
  ADD CONSTRAINT "pr_review_evaluations_pr_number_range" CHECK ("pr_number" BETWEEN 1 AND 1000000000),
  ADD CONSTRAINT "pr_review_evaluations_run_sequence_positive" CHECK ("run_sequence" >= 1),
  ADD CONSTRAINT "pr_review_evaluations_base_sha_hex" CHECK ("base_sha" ~ '^[0-9a-f]{40}$'),
  ADD CONSTRAINT "pr_review_evaluations_head_sha_hex" CHECK ("head_sha" ~ '^[0-9a-f]{40}$'),
  ADD CONSTRAINT "pr_review_evaluations_external_run_id_format" CHECK ("external_run_id" IS NULL OR "external_run_id" ~ '^[A-Za-z0-9._-]{1,128}$'),
  ADD CONSTRAINT "pr_review_evaluations_total_duration_range" CHECK ("total_duration_ms" IS NULL OR "total_duration_ms" BETWEEN 0 AND 1500000),
  ADD CONSTRAINT "pr_review_evaluations_comparisons_count_range" CHECK ("comparisons_count" BETWEEN 0 AND 4000),
  ADD CONSTRAINT "pr_review_evaluations_changed_test_files_array" CHECK (jsonb_typeof("changed_test_files") = 'array' AND jsonb_array_length("changed_test_files") <= 100),
  ADD CONSTRAINT "pr_review_evaluations_changed_test_files_total_check" CHECK ("changed_test_files_total" >= jsonb_array_length("changed_test_files")),
  ADD CONSTRAINT "pr_review_evaluations_changed_test_files_truncated_check" CHECK ("changed_test_files_truncated" = ("changed_test_files_total" > jsonb_array_length("changed_test_files"))),
  ADD CONSTRAINT "pr_review_evaluations_config_source_object" CHECK ("config_source" IS NULL OR jsonb_typeof("config_source") = 'object'),
  ADD CONSTRAINT "pr_review_evaluations_summary_counts_object" CHECK ("summary_counts" IS NULL OR jsonb_typeof("summary_counts") = 'object'),
  ADD CONSTRAINT "pr_review_evaluations_completed_after_created" CHECK ("completed_at" IS NULL OR "completed_at" >= "created_at"),
  ADD CONSTRAINT "pr_review_evaluations_approved_by_github_id_positive" CHECK ("approved_by_github_user_id" IS NULL OR "approved_by_github_user_id" > 0),
  ADD CONSTRAINT "pr_review_evaluations_approval_execution_check" CHECK (
    ("approval_status" = 'awaiting_approval' AND "execution_status" IN ('pending', 'cancelled'))
    OR ("approval_status" = 'rejected' AND "execution_status" = 'cancelled')
    OR ("approval_status" IN ('not_required', 'approved') AND "execution_status" IN ('pending', 'queued', 'running', 'finished', 'cancelled'))
  ),
  ADD CONSTRAINT "pr_review_evaluations_execution_status_outcome_check" CHECK (
    ("execution_status" = 'finished' AND "status" IS NOT NULL AND "completed_at" IS NOT NULL)
    OR ("execution_status" <> 'finished' AND "status" IS NULL AND "completed_at" IS NULL)
  ),
  ADD CONSTRAINT "pr_review_evaluations_incomplete_reason_check" CHECK (
    ("status" IS NOT DISTINCT FROM 'incomplete' AND "incomplete_reason" IS NOT NULL)
    OR ("status" IS DISTINCT FROM 'incomplete' AND "incomplete_reason" IS NULL)
  ),
  ADD CONSTRAINT "pr_review_evaluations_approval_metadata_check" CHECK (
    (
      "approval_status" = 'approved'
      AND "approved_at" IS NOT NULL
      AND ("approved_by_user_id" IS NOT NULL OR "approved_by_github_user_id" IS NOT NULL)
      AND "rejected_at" IS NULL
    )
    OR (
      "approval_status" = 'rejected'
      AND "rejected_at" IS NOT NULL
      AND "approved_at" IS NULL
      AND "approved_by_user_id" IS NULL
      AND "approved_by_github_user_id" IS NULL
    )
    OR (
      "approval_status" IN ('awaiting_approval', 'not_required')
      AND "approved_at" IS NULL
      AND "approved_by_user_id" IS NULL
      AND "approved_by_github_user_id" IS NULL
      AND "rejected_at" IS NULL
    )
  ),
  -- ADR-016 evaluates infrastructure_error before incomplete, so findings_limit_exceeded forbids only completed.
  ADD CONSTRAINT "pr_review_evaluations_findings_limit_not_completed" CHECK (
    NOT "findings_limit_exceeded" OR "status" IS NULL OR "status" <> 'completed'
  );

-- CheckConstraints: pr_review_attempts
ALTER TABLE "pr_review_attempts"
  ADD CONSTRAINT "pr_review_attempts_commit_sha_hex" CHECK ("commit_sha" ~ '^[0-9a-f]{40}$'),
  ADD CONSTRAINT "pr_review_attempts_attempt_number_range" CHECK ("attempt_number" IN (1, 2)),
  ADD CONSTRAINT "pr_review_attempts_command_id_format" CHECK ("command_id" ~ '^[a-z0-9._-]{1,64}$'),
  ADD CONSTRAINT "pr_review_attempts_exit_code_range" CHECK ("exit_code" IS NULL OR "exit_code" BETWEEN -1 AND 255),
  ADD CONSTRAINT "pr_review_attempts_duration_range" CHECK ("duration_ms" BETWEEN 0 AND 300000),
  ADD CONSTRAINT "pr_review_attempts_output_bytes_range" CHECK ("output_bytes" BETWEEN 0 AND 16777216),
  ADD CONSTRAINT "pr_review_attempts_tests_count_range" CHECK ("tests_count" BETWEEN 0 AND 2000),
  ADD CONSTRAINT "pr_review_attempts_duplicate_test_count_non_negative" CHECK ("duplicate_test_count" >= 0),
  ADD CONSTRAINT "pr_review_attempts_duplicate_test_ids_match" CHECK ("duplicate_test_ids" = ("duplicate_test_count" > 0)),
  -- Higher-priority failure statuses (infra_error, oom_killed, timed_out, etc.) may coincide with limit flags.
  ADD CONSTRAINT "pr_review_attempts_output_truncated_not_completed" CHECK (NOT "output_truncated" OR "status" <> 'completed'),
  ADD CONSTRAINT "pr_review_attempts_tests_limit_not_completed" CHECK (NOT "tests_limit_exceeded" OR "status" <> 'completed'),
  ADD CONSTRAINT "pr_review_attempts_ignored_only_infra_error" CHECK (NOT "ignored_for_reduction" OR "status" = 'infra_error'),
  ADD CONSTRAINT "pr_review_attempts_incomplete_reason_check" CHECK (
    ("status" = 'incomplete' AND "incomplete_reason" IS NOT NULL)
    OR ("status" <> 'incomplete' AND "incomplete_reason" IS NULL)
  ),
  ADD CONSTRAINT "pr_review_attempts_finished_after_started" CHECK ("finished_at" >= "started_at");

-- CheckConstraints: pr_review_findings
ALTER TABLE "pr_review_findings"
  ADD CONSTRAINT "pr_review_findings_finding_key_format" CHECK ("finding_key" ~ '^[a-z0-9-]{1,64}$'),
  ADD CONSTRAINT "pr_review_findings_rule_id_format" CHECK ("rule_id" ~ '^[a-z0-9._-]{1,64}$'),
  ADD CONSTRAINT "pr_review_findings_title_bytes" CHECK (octet_length("title") BETWEEN 1 AND 120),
  ADD CONSTRAINT "pr_review_findings_message_bytes" CHECK (octet_length("message") BETWEEN 1 AND 1024),
  ADD CONSTRAINT "pr_review_findings_evidence_array" CHECK (jsonb_typeof("evidence") = 'array' AND jsonb_array_length("evidence") BETWEEN 1 AND 5),
  ADD CONSTRAINT "pr_review_findings_total_count_check" CHECK ("total_count" >= jsonb_array_length("evidence")),
  ADD CONSTRAINT "pr_review_findings_evidence_truncated_check" CHECK ("evidence_truncated" = ("total_count" > jsonb_array_length("evidence")));

-- CheckConstraints: pr_review_artifacts
ALTER TABLE "pr_review_artifacts"
  ADD CONSTRAINT "pr_review_artifacts_sha256_hex" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "pr_review_artifacts_bytes_match_payload" CHECK ("bytes" > 0 AND "bytes" = octet_length("payload")),
  ADD CONSTRAINT "pr_review_artifacts_bytes_cap_by_kind" CHECK (
    ("kind" = 'attempt_tests' AND "bytes" <= 5242880)
    OR ("kind" = 'comparison_list' AND "bytes" <= 4194304)
    OR ("kind" = 'attempt_log_tail' AND "bytes" <= 65536)
  );

-- Backfill registered_repos from existing challenges.
INSERT INTO "registered_repos" ("repo_lower", "kind")
SELECT LOWER("repo"), 'challenge'::"repo_kind"
FROM "challenges";

-- Maintain registered_repos atomically via AFTER triggers so challenge upserts keep working unchanged
-- and concurrent inserts at READ COMMITTED serialize on the registered_repos primary key.
CREATE OR REPLACE FUNCTION sync_registered_repo()
RETURNS TRIGGER AS $$
DECLARE
  expected_kind "repo_kind" := TG_ARGV[0]::"repo_kind";
  new_lower TEXT;
  old_lower TEXT;
  existing_kind "repo_kind";
BEGIN
  IF TG_OP = 'INSERT' THEN
    new_lower := LOWER(NEW."repo");
    BEGIN
      INSERT INTO "registered_repos" ("repo_lower", "kind")
      VALUES (new_lower, expected_kind);
    EXCEPTION WHEN unique_violation THEN
      SELECT "kind" INTO existing_kind
      FROM "registered_repos"
      WHERE "repo_lower" = new_lower;
      RAISE EXCEPTION 'Repository "%" is already registered as "%"', NEW."repo", COALESCE(existing_kind::text, 'unknown')
        USING ERRCODE = '23505',
              CONSTRAINT = 'registered_repos_pkey';
    END;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    old_lower := LOWER(OLD."repo");
    new_lower := LOWER(NEW."repo");
    IF old_lower = new_lower THEN
      RETURN NEW;
    END IF;
    DELETE FROM "registered_repos"
    WHERE "repo_lower" = old_lower AND "kind" = expected_kind;
    BEGIN
      INSERT INTO "registered_repos" ("repo_lower", "kind")
      VALUES (new_lower, expected_kind);
    EXCEPTION WHEN unique_violation THEN
      SELECT "kind" INTO existing_kind
      FROM "registered_repos"
      WHERE "repo_lower" = new_lower;
      RAISE EXCEPTION 'Repository "%" is already registered as "%"', NEW."repo", COALESCE(existing_kind::text, 'unknown')
        USING ERRCODE = '23505',
              CONSTRAINT = 'registered_repos_pkey';
    END;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    DELETE FROM "registered_repos"
    WHERE "repo_lower" = LOWER(OLD."repo") AND "kind" = expected_kind;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "challenges_sync_registered_repo_insert"
  AFTER INSERT ON "challenges"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('challenge');

CREATE TRIGGER "challenges_sync_registered_repo_update"
  AFTER UPDATE OF "repo" ON "challenges"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('challenge');

CREATE TRIGGER "challenges_sync_registered_repo_delete"
  AFTER DELETE ON "challenges"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('challenge');

CREATE TRIGGER "pr_review_projects_sync_registered_repo_insert"
  AFTER INSERT ON "pr_review_projects"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('pr_review');

CREATE TRIGGER "pr_review_projects_sync_registered_repo_update"
  AFTER UPDATE OF "repo" ON "pr_review_projects"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('pr_review');

CREATE TRIGGER "pr_review_projects_sync_registered_repo_delete"
  AFTER DELETE ON "pr_review_projects"
  FOR EACH ROW EXECUTE FUNCTION sync_registered_repo('pr_review');

-- Keep registered_repos consistent when TRUNCATE bypasses row-level DELETE triggers.
CREATE OR REPLACE FUNCTION truncate_registered_repos_by_kind()
RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM "registered_repos"
  WHERE "kind" = TG_ARGV[0]::"repo_kind";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "challenges_sync_registered_repo_truncate"
  AFTER TRUNCATE ON "challenges"
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_registered_repos_by_kind('challenge');

CREATE TRIGGER "pr_review_projects_sync_registered_repo_truncate"
  AFTER TRUNCATE ON "pr_review_projects"
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_registered_repos_by_kind('pr_review');
