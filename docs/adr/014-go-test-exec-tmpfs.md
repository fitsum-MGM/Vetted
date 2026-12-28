# ADR-014: Executable Temporary Filesystem Only for Go Test Phase

Status: Accepted  
Date: 2026-12-28

## Context

`go test` compiles each package's test binary (`*.test`) into a temporary directory under `/tmp` (for example `/tmp/go-build*/b001/hello.test`) and executes it directly.

Because `@grader/sandbox` mounts `/tmp` with `--tmpfs /tmp:rw,noexec,nosuid,nodev,size=<n>m` by default, running the `go-api` runner against real Docker fails with:

```text
fork/exec /tmp/go-build845692791/b001/hello.test: permission denied
```

Previously, the `go-api` runner was only exercised against mock sandboxes, so this failure was not caught until real Docker testing ran.

In addition, the `install()` phase of `go-api` runs `go mod download` without enabling container networking. Because `@grader/sandbox` defaults to `--network none` and `networkMode` only permits `none` or another managed container namespace, external Go modules cannot be downloaded yet.

## Decision

1. **Add a narrow opt-in `allowExecTmp` flag (default `false`):** `@grader/sandbox` adds `allowExecTmp?: boolean` to `SandboxRunInput`. `validateRunInput()` requires it to be a boolean when provided, and `buildDockerArgs()` keeps `noexec` unless `input.allowExecTmp === true`.
2. **Enable `allowExecTmp: true` only in the `go-api` test phase:** `packages/runners/src/go-api/index.ts` sets `allowExecTmp: true` solely on the `go test` call inside `runTests()`. All other sandbox runs—including `go-api`'s `install()` (`go mod download`) and `analyze()` (`gofmt`, `go vet`), `node-crud`, and `verifySupport()` preflight—keep `/tmp` mounted `noexec`.
3. **Preserve all other isolation controls and limits:** When `allowExecTmp: true` is set, `/tmp` becomes `rw,exec,nosuid,nodev,size=<n>m` while keeping:
   - `--network none` (no outbound network or DNS)
   - `--read-only` rootfs and read-only `/workspace`
   - `--cap-drop ALL` and `--security-opt no-new-privileges`
   - `--user 65534:65534`
   - `--ipc none`, `--init`, `--pull never`
   - existing memory/swap, CPU, PID, timeout, output, `nofile`, `core=0`, `fsize`, and `tmpfsMb` limits
4. **Do not enable network for Go module downloads yet:** External Go modules remain unsupported. Only standard-library-only Go submissions (modules whose `go.mod` requires no external downloads) run end-to-end in the sandbox today. Supporting external modules will require a separate design (for example, a pre-baked read-only module image analogous to `grader-node-crud-deps:1` or a dedicated proxy/install policy aligned with [ADR-004](004-two-phase-sandbox-execution.md)).
5. **Cover both invariants in CI:** `.github/workflows/sandbox-hostile.yml` pulls `golang:1.23-alpine` and runs both `packages/sandbox` (verifying the default stays `noexec`) and `packages/runners` (running `go-api.docker.test.ts` against real Docker).

## Alternatives considered

- **Remove `noexec` globally for all sandbox runs:** Rejected because it widens the attack surface for Node.js runs, lint/analysis steps, and preflight checks that never need to execute newly written files in `/tmp`.
- **Mount a second executable tmpfs (e.g., `/gotmp`) with `GOTMPDIR=/gotmp`:** Deferred because it splits tmpfs size accounting across two mounts against the same cgroup memory limit, depends on Docker creating/mounting an extra top-level path on a read-only rootfs, and leaves `TMPDIR` non-executable for Go tests that invoke helper binaries in `t.TempDir()`.
- **Pre-compile Go binaries on the host or outside the sandbox:** Rejected because compiling untrusted candidate Go code outside the sandbox violates isolation guarantees (Go compiler plugins, `go:embed`, build resource exhaustion, and compiler bugs).

## Consequences

### Positive

- `go-api` executes stdlib-only Go test suites reliably in real Docker.
- Every non-Go-test sandbox run keeps `/tmp` mounted `noexec` by default, enforced by both unit tests and live Docker tests.
- No network access is granted to any sandbox phase.

### Costs and security trade-offs

- **Executable `/tmp` during `go test`:** Untrusted Go test code running in `runTests()` can write and execute binaries from `/tmp` (up to `tmpfsMb` and `fsize=67108864`). This is an explicit trade-off required to run Go's compiled test binaries. Residual risk is bounded by `nosuid`, `nodev`, `--cap-drop ALL`, `no-new-privileges`, UID `65534:65534`, `--network none`, `--read-only`, `--pids-limit`, `--memory`/`--memory-swap`, `--cpus`, and wall-clock timeout.
- **No external Go modules yet:** Submissions referencing third-party modules in `go.mod` fail during `install()` because outbound networking remains disabled.
