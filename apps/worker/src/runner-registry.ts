import {
  createGoApiRunner,
  createNodeCrudRunner,
  createRunnerRegistry,
  type RunnerRegistry,
} from '@grader/runners';
import type { SandboxRunner } from '@grader/sandbox';

export interface CreateWorkerRunnerRegistryOptions {
  sandbox: SandboxRunner;
  harnessDir: string;
  nodeCrudDepsImage: string;
  nodeCrudHarnessImage: string;
  /** Explicit allowlist mapping logical Go testSuite names to official test directories. */
  goTestSuites?: Readonly<Record<string, string>>;
}

/**
 * Create the worker's production RunnerRegistry containing every supported challenge runner.
 */
export function createWorkerRunnerRegistry(
  options: CreateWorkerRunnerRegistryOptions,
): RunnerRegistry {
  const registry = createRunnerRegistry();
  registry.register(
    createNodeCrudRunner({
      sandbox: options.sandbox,
      harnessDir: options.harnessDir,
      depsImage: options.nodeCrudDepsImage,
      harnessImage: options.nodeCrudHarnessImage,
      expectedPort: 3000,
      templateDependencies: ['express'],
    }),
  );
  registry.register(
    createGoApiRunner({
      sandbox: options.sandbox,
      testFilesDirBySuite: options.goTestSuites ?? {},
    }),
  );
  return registry;
}
