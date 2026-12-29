# Go API Runner (`go-api`)

The `go-api` runner evaluates stdlib-only Go HTTP API submissions using official `*_test.go` test suites executed inside `golang:1.23-alpine`.

## Registering a `go-api` Challenge (`testSuite`)

The worker maps logical `testSuite` names to official test directories (never repository names and never filesystem paths built from challenge config). When registering a `go-api` challenge row in `challenges`, set `config.testSuite` to a known suite name alongside any other challenge settings (`scoring`, `feedback`, `similarityThreshold`):

```json
{
  "testSuite": "go-tasks-api",
  "scoring": {
    "version": 1,
    "weights": {
      "functional": 50,
      "quality": 20,
      "checklist": 15,
      "hygiene": 10,
      "documentation": 5
    },
    "levelPoints": { "required": 2, "recommended": 1 },
    "penalties": {
      "committedNodeModules": 30,
      "extraDependencyEach": 15,
      "extraDependencyMax": 45
    }
  }
}
```

- **Currently registered suite:** `go-tasks-api` -> `fixtures/challenges/go-tasks-api/official-tests` (configured in `apps/worker/src/index.ts` and passed to `createWorkerRunnerRegistry` via `goTestSuites`).
- **Missing or unknown suite, or zero reported tests:** If `config.testSuite` is omitted or not in the worker's allowlist, or if `go test` finishes with zero reported tests and no compile failure, the run is marked unscorable with finding `no_tests` (`failure_reason = 'unscorable_no_tests'`) and never receives a score of zero. No fallback to another suite occurs.
- **Seed behavior:** Running `runSeed(client, { includeGoTasksApi: true })` (or `SEED_GO_TASKS_API=1`) sets `testSuite: "go-tasks-api"` on both new and existing `example-org/go-tasks-api` rows without overwriting other keys in `config`.
- **Worker Docker image note:** `apps/worker/Dockerfile` does **not** support `WORKER_HANDLER=runner` mode yet—it does not bundle `fixtures/challenges/go-tasks-api/official-tests` or `challenges/node-crud/harness`. Run `WORKER_HANDLER=runner` directly from a repo checkout on a dedicated worker host.

## Official Test Staging

Before invoking `go test`, `runTests()` copies the submission workspace into a fresh sibling directory (`.go-test-stage-*`) inside the sandbox root:

- **Candidate tests excluded:** Every `*_test.go` entry (in the root or any subpackage) is omitted from the staged copy. This also excludes candidate `TestMain` functions, since Go only recognizes `TestMain` in `*_test.go` files.
- **Symlinks skipped safely:** Symlinks are never copied or followed (neither the link nor its target is ever touched or removed). This prevents symlinked `*_test.go` files and symlinked subpackage directories from interfering with official test injection.
- **Workspace redirection disabled:** `go.work` and `go.work.sum` are omitted from the staged copy and `GOWORK=off` is set in the `go test` environment.
- **Original workspace untouched:** Official tests are written only into the staged copy, and the copy is deleted in a `finally` block (including on errors, timeouts, and abort). Consequently, `analyze()` (`gofmt`, `go vet`, secret scan, complexity) and similarity fingerprinting never see injected official tests.

## Sandbox Constraints & Limits

- **No network:** Both `install()` (`go mod download`) and `runTests()` run with `--network none`. External Go modules are **not supported yet** (see [ADR-014](../adr/014-go-test-exec-tmpfs.md)).
- **Executable `/tmp` only for `go test`:** Only `runTests()` opts into `allowExecTmp: true` so Go can execute compiled `*.test` binaries under `/tmp`. `install()` and `analyze()` stay `noexec`.
- **Memory limiting:** Both `go test` and `go vet` run with `-p=1` and `GOMAXPROCS=1` to fit within the `512m` / `1`-CPU sandbox.
- **Unscorable incomplete runs:** `out_of_memory` (from Docker `State.OOMKilled`), `output_truncated`, and `too_many_tests` (`>200` tests) return `report: null` with a corresponding error finding so incomplete runs never look like a pass or a `compile_error`.

## Remaining Risks (Same-Process Execution)

**Test results cannot be guaranteed unforgeable** while submitted Go code executes in the same OS process as the official tests:

- **`init()` functions in normal `.go` files** run before official tests in the same test binary. They can call `os.Exit(0)`, mutate package globals (such as `http.DefaultServeMux` or `testing` state), or write forged `=== RUN` / `--- PASS:` lines directly to `stdout` (which Go's `test2json` converts into `pass` events).
- **`go.mod` `replace` directives** pointing to local paths inside the container can still resolve even with `GOWORK=off` and `--network none`.
- **Build tags (`//go:build`)** in submitted non-test `.go` files can conditionally change which submitted code compiles (custom tags are not passed via `-tags`, so default-tagged code runs).
- **In-process environment/file inspection:** Submitted code shares the test process's environment and read-only mounts.
- **Submitted `*_test.go` in `analyze()`:** Because `analyze()` inspects the untouched original workspace, `gofmt -l .`, `go vet`, and secret scanning still scan candidate-submitted `*_test.go` files (which is expected for static hygiene, though separate from grading official tests).

Achieving strong forgery resistance would require running the candidate server in a separate container and testing it over loopback HTTP (as `node-crud` does).
