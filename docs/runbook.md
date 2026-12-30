# Operator Runbook

## 1. Deployment Topology

### Control Plane vs. Isolated Worker VM

- **Control Plane (`apps/api`, `apps/dashboard`, PostgreSQL, Redis):**
  - Runs behind a TLS-terminating reverse proxy (`TRUST_PROXY` set to the exact proxy hop count).
  - Never has access to a Docker daemon or untrusted candidate workspaces.
- **Dedicated Worker VM (`apps/worker` with `WORKER_HANDLER=runner`):**
  - Runs directly on a dedicated Linux host with Docker Engine installed (never inside a container with `/var/run/docker.sock` mounted).
  - `SANDBOX_ROOT` points to a dedicated local directory (e.g., `/var/lib/grader/sandboxes`) with sufficient disk space and no sensitive host files.
  - Egress firewall rules block access to cloud instance metadata endpoints (`169.254.169.254`) and internal control-plane services other than PostgreSQL, Redis, and GitHub API/Go module proxy during the install phase.
  - Pre-pull and build required sandbox images on the worker VM:
    ```bash
    docker pull node:26-slim
    docker pull golang:1.23-alpine
    npm run challenge:build:node-crud
    ```

## 2. Health & Observability Checks

- **API health:** `GET /health` returns `200 {"status":"ok","db":"ok","redis":"ok","activeWorkers":N}` (`degraded` if `activeWorkers === 0`, `503` if DB or Redis is unreachable).
- **Queue & submission counts:** `GET /queue/stats` (requires `admin` or `reviewer` JWT) returns BullMQ `waiting`/`active`/`delayed`/`completed`/`failed` counts alongside PostgreSQL submission counts by status.
- **Metrics:** `GET /metrics` (requires `METRICS_TOKEN` bearer auth or `admin` JWT) supports JSON and Prometheus `text/plain` (`Accept: text/plain`).

## 3. Incident Recovery

### Handling Queue Backlogs

1. Check `GET /queue/stats` and `GET /health` to confirm `activeWorkers > 0` and verify whether `waiting` jobs are draining.
2. Inspect worker logs for `sandbox_error`, `github_api_error`, or Docker daemon errors.
3. If the worker host has spare CPU/RAM, increase `WORKER_CONCURRENCY` (up to `16`) or start an additional isolated worker VM pointing to the same `DATABASE_URL` and `REDIS_URL`.
4. Verify no orphaned sandbox containers are consuming resources on the worker VM:
   ```bash
   docker ps -a --filter label=grader.sandbox=1
   ```

### Recovering Stale or Stuck Runs

- **Automatic recovery:**
  - `apps/worker` runs `startReconcilerLoop` (every `RECONCILE_INTERVAL_SECONDS`, default `60s`) to re-enqueue `queued` submissions older than `RECONCILE_AFTER_SECONDS` without an active/waiting BullMQ job.
  - `apps/worker` runs `startStaleRunDetector` (every `STALE_SWEEP_INTERVAL_MS`, default `60s`) to mark `running` grading runs older than `STALE_RUN_THRESHOLD_MS` (`15m`) as `failed` (`stale_run_recovered`) and enqueue a retry up to `3` attempts.
- **Manual recovery after a worker crash:**
  1. Restart the worker process; startup automatically runs `sandbox.removeStaleSandboxes(300)` to clean up leftover `grader-sandbox-*` containers.
  2. Confirm via `GET /queue/stats` that `running` counts return to normal within one stale-sweep interval.

### Rotating GitHub App Keys & Webhook Secrets

1. **GitHub App Private Key (`GITHUB_APP_PRIVATE_KEY`):**
   - Generate a new private key in the GitHub App settings without revoking the old key yet.
   - Update `GITHUB_APP_PRIVATE_KEY` in the worker environment and perform a rolling restart of `apps/worker`.
   - Confirm new jobs fetch tarballs and sync PR feedback cleanly, then revoke the old private key in GitHub.
2. **GitHub Webhook Secret (`GITHUB_WEBHOOK_SECRET`):**
   - Generate a new secret (`openssl rand -hex 32`).
   - Update `GITHUB_WEBHOOK_SECRET` in the GitHub App/repository webhook settings and in `apps/api`, then restart `apps/api`.
   - Monitor API logs for `outcome: 'invalid_signature'` spikes.

### Manual Data Retention Purge

- The worker runs `purgeExpiredSubmissions` automatically every `RETENTION_SWEEP_INTERVAL_MS` (default 24h) for submissions older than `DATA_RETENTION_DAYS` (default `90`).
- To trigger a purge immediately, authenticate as an `admin` user and call:
  ```bash
  curl -X POST http://127.0.0.1:3000/admin/retention/run \
    -H "Authorization: Bearer <ADMIN_JWT>"
  ```
- Inspect `audit_log` (`action = 'retention.purge'`) for `submissions`, `logs`, and `candidates` deleted counts.

### Recovering from a Failed `20261229133000_pr_review_mode` Duplicate-Repo Preflight

The `20261229133000_pr_review_mode` migration starts with a preflight check before creating any tables, types, indexes, or triggers. If existing `challenges` rows collide case-insensitively on `repo`, `prisma migrate deploy` aborts with:

```text
Cannot enable case-insensitive repository exclusivity: duplicate challenges found (case-insensitive): <repo_list>
```

No PR review tables are created and existing `challenges` rows are untouched, but Prisma records the migration as failed in `_prisma_migrations`, blocking further deploys until resolved.

1. **Back up the database** before changing challenge records.
2. **Inspect the colliding rows** and their referencing counts:
   ```sql
   SELECT c.id, c.name, c.repo, LOWER(c.repo) AS repo_lower, c.created_at,
          (SELECT COUNT(*) FROM submissions s WHERE s.challenge_id = c.id) AS submission_count,
          (SELECT COUNT(*) FROM pr_comments p WHERE p.challenge_id = c.id) AS pr_comment_count
   FROM challenges c
   WHERE LOWER(c.repo) IN (
     SELECT LOWER(repo)
     FROM challenges
     GROUP BY LOWER(repo)
     HAVING COUNT(*) > 1
   )
   ORDER BY LOWER(c.repo), c.created_at;
   ```
3. **Eliminate the duplicates** in a transaction:
   - If the rows represent the **same** repository, pick one canonical `id` (with the desired repo casing), reassign any rows in `submissions` and `pr_comments` from the duplicate `id` to the canonical `id` (resolving any conflicts on `submissions(challenge_id, candidate_id, commit_sha)` or `pr_comments(challenge_id, pr_number)` because foreign keys use `ON DELETE RESTRICT`), then delete the duplicate challenge row.
   - If the rows represent **distinct** repositories, rename the non-canonical `repo` value to its correct `owner/name`.
4. **Confirm zero case-insensitive duplicates remain:**
   ```sql
   SELECT LOWER(repo) AS repo_lower, COUNT(*)
   FROM challenges
   GROUP BY LOWER(repo)
   HAVING COUNT(*) > 1;
   ```
5. **Mark the failed migration as rolled back** (use `--rolled-back`, not `--applied`, because the preflight aborted before any DDL ran):
   ```bash
   DATABASE_URL="$DATABASE_URL" npm exec --workspace=packages/db -- \
     prisma migrate resolve --rolled-back 20261229133000_pr_review_mode
   ```
6. **Re-run `prisma migrate deploy`** and verify the migration completes and backfills `registered_repos`:
   ```bash
   DATABASE_URL="$DATABASE_URL" npm run db:migrate:deploy --workspace=packages/db
   DATABASE_URL="$DATABASE_URL" npm exec --workspace=packages/db -- prisma migrate status
   ```

## 4. Running the Adversarial Security Suite

Run the adversarial container containment suite only on a development or staging worker host (never on a live production worker handling candidate traffic):

```bash
docker pull node:26-slim
RUN_DOCKER_TESTS=1 npx vitest run tests/security/sandbox-adversarial.test.ts
```

Verify zero sandbox containers remain afterward:

```bash
docker ps -aq --filter label=grader.sandbox=1
```
